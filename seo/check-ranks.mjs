#!/usr/bin/env node
// Weekly SERP rank check on Serper's free tier (2,500 one-time credits, no card).
// Hard rule: never spend money. The script refuses to run past the free-credit
// budget; Serper cannot bill without a card on file, and we stop before that.
//
// Env:
//   SERPER_API_KEY         required; if absent the run exits 0 with a notice
//   CLOUDFLARE_API_TOKEN   required to write the snapshot back to KV
//   CF_ACCOUNT_ID          optional override
//   CF_KV_NAMESPACE_ID     optional override
//
// Reads seo/keywords.json, writes KV key "seo-ranks-v1" and tracks cumulative
// credit usage in KV key "seo-usage" so the cap survives across runs.

const FREE_CREDIT_BUDGET = 2500;      // Serper free tier, one-time
const SAFETY_RESERVE = 50;            // stop early; never touch the last credits
const SERPER_ENDPOINT = 'https://google.serper.dev/search';

const ACCOUNT = process.env.CF_ACCOUNT_ID || '237ef22a40a045085f1b6bd5b74ced59';
const NAMESPACE = process.env.CF_KV_NAMESPACE_ID || 'ba7575e87b524a44ba7d1233784f0701';
const KV_BASE = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/storage/kv/namespaces/${NAMESPACE}/values`;

const SERPER_KEY = process.env.SERPER_API_KEY || '';
const CF_TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';

// Domains that signal a weak SERP for a property search: no specialist site
// answering the query means a city page can realistically win it.
const WEAK_SIGNALS = [
  'reddit.com', 'quora.com', 'wikipedia.org', 'facebook.com', 'youtube.com',
  'pinterest.', 'tiktok.com', 'twitter.com', 'x.com', 'instagram.com',
  'tripadvisor.', 'medium.com', 'stackoverflow.com',
];

function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function isWeak(domain) {
  return WEAK_SIGNALS.some(w => domain === w || domain.endsWith('.' + w) || domain.includes(w));
}

async function kvGet(key) {
  const r = await fetch(`${KV_BASE}/${key}`, { headers: { Authorization: `Bearer ${CF_TOKEN}` } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`KV GET ${key} failed: HTTP ${r.status}`);
  return r.json();
}

async function kvPut(key, value) {
  const r = await fetch(`${KV_BASE}/${key}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${CF_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
  if (!r.ok) throw new Error(`KV PUT ${key} failed: HTTP ${r.status}`);
}

async function serper(kw) {
  const r = await fetch(SERPER_ENDPOINT, {
    method: 'POST',
    headers: { 'X-API-KEY': SERPER_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: kw.q, gl: kw.gl, hl: kw.hl, num: 10 }),
  });
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    throw new Error(`Serper HTTP ${r.status}: ${text.slice(0, 120)}`);
  }
  return r.json();
}

async function main() {
  const startedAt = new Date().toISOString();

  if (!SERPER_KEY) {
    console.log('SERPER_API_KEY not set - skipping rank check (no key, no spend).');
    return;
  }
  if (!CF_TOKEN) throw new Error('CLOUDFLARE_API_TOKEN not set');

  const keywords = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('./keywords.json', import.meta.url), 'utf8'));

  const usage = (await kvGet('seo-usage').catch(() => null)) || { total_queries: 0, runs: 0 };
  const remaining = FREE_CREDIT_BUDGET - SAFETY_RESERVE - (usage.total_queries || 0);
  if (remaining <= 0) {
    console.log(`Free-credit budget exhausted (${usage.total_queries} used). Not querying; no spend.`);
    await kvPut('seo-ranks-v1', {
      at: startedAt,
      status: 'paused-out-of-free-credits',
      credits: { budget: FREE_CREDIT_BUDGET, used: usage.total_queries, remaining: 0 },
      note: 'Rank checks paused: Serper free credits used up. Never auto-buys more.',
    });
    return;
  }

  const batch = keywords.slice(0, Math.min(keywords.length, remaining));
  console.log(`Checking ${batch.length} of ${keywords.length} keywords (${remaining} free credits left before this run).`);

  const results = [];
  let queried = 0;
  for (const kw of batch) {
    try {
      const data = await serper(kw);
      queried += 1;
      const organic = (data.organic || []).slice(0, 10).map((o, i) => ({
        pos: i + 1,
        domain: domainOf(o.link || ''),
        title: (o.title || '').slice(0, 120),
      }));
      const st = organic.find(o => o.domain === 'sauletrust.com' || o.domain.endsWith('.sauletrust.com'));
      const weakCount = organic.filter(o => isWeak(o.domain)).length;
      results.push({
        q: kw.q,
        city: kw.city,
        checked: new Date().toISOString(),
        sauletrust_pos: st ? st.pos : null,
        top10: organic,
        weak_results: weakCount,
        open: !st && weakCount >= 2,
      });
    } catch (err) {
      results.push({ q: kw.q, city: kw.city, checked: new Date().toISOString(), error: String(err).slice(0, 160) });
      if (/HTTP 4(01|03|29)/.test(String(err))) {
        console.log('Serper rejected the key or credits are gone; stopping the batch. No spend possible without a card.');
        break;
      }
    }
    await new Promise(res => setTimeout(res, 300)); // be polite, ~3 rps
  }

  usage.total_queries = (usage.total_queries || 0) + queried;
  usage.runs = (usage.runs || 0) + 1;
  usage.last_run = startedAt;
  await kvPut('seo-usage', usage);

  const snapshot = {
    at: startedAt,
    status: 'ok',
    credits: {
      budget: FREE_CREDIT_BUDGET,
      used: usage.total_queries,
      remaining: Math.max(0, FREE_CREDIT_BUDGET - usage.total_queries),
      note: 'Free tier only. Checks pause automatically at the budget; nothing is ever bought.',
    },
    keywords_total: keywords.length,
    keywords_checked: results.filter(r => !r.error).length,
    sauletrust_top10: results.filter(r => r.sauletrust_pos && r.sauletrust_pos <= 10).length,
    open_keywords: results.filter(r => r.open).length,
    results,
  };
  await kvPut('seo-ranks-v1', snapshot);
  console.log(`Done: ${queried} queries, total used ${usage.total_queries}/${FREE_CREDIT_BUDGET}. Open keywords: ${snapshot.open_keywords}, sauletrust top-10: ${snapshot.sauletrust_top10}.`);
}

main().catch(err => { console.error(String(err)); process.exit(1); });
