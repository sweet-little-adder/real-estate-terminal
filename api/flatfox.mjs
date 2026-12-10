// Flatfox public API source for Swiss cities. Free, unauthenticated.
// Discovery comes from the pin (map) endpoint, which third-party reports say
// serves fuzzed prices/areas to deter scrapers, so every displayed number is
// re-read from the per-listing detail lookup before it is shown.
const HOST='https://flatfox.ch';
const CITIES={
  zurich:{name:'Zurich',bbox:[47.30,8.45,47.45,8.65]},
  geneva:{name:'Geneva',bbox:[46.17,6.08,46.25,6.19]},
  lugano:{name:'Lugano',bbox:[45.99,8.90,46.06,9.00]},
};
export function matchCity(raw){
  const c=String(raw||'').trim().toLowerCase().replace(/,\s*switzerland$/,'').normalize('NFD').replace(/[̀-ͯ]/g,'');
  const k=c==='geneve'?'geneva':c;
  return Object.prototype.hasOwnProperty.call(CITIES,k)?k:null;
}
const safe=path=>{try{const u=new URL(path,HOST);return u.protocol==='https:'&&u.hostname==='flatfox.ch'&&!u.username&&!u.password&&u.port===''}catch{return false}};
const absImg=u=>{try{const x=new URL(u,HOST);return(x.hostname==='flatfox.ch'||x.hostname==='cdn.flatfox.ch')&&x.protocol==='https:'?x.href:null}catch{return null}};
async function get(path){
  if(!safe(path))throw Error('Invalid source');
  const r=await fetch(new URL(path,HOST),{redirect:'error',signal:AbortSignal.timeout(12000),headers:{'user-agent':'SauleTrust/1.0 Property source lookup',accept:'application/json'}});
  if(!r.ok)throw Error('Source unavailable');
  const t=await r.text();if(t.length>6e6)throw Error('Oversized source');
  return JSON.parse(t);
}
const RESIDENTIAL=new Set(['APARTMENT','HOUSE']);
const SKIP=/garage|parking|commercial|office|retail|storage|plot|land|hobby/i;
const fmt=n=>'CHF '+String(n).replace(/\B(?=(\d{3})+(?!\d))/g,'’');
function normalize(d,rent){
  if(!d||d.status!=='act')return null;
  if(!RESIDENTIAL.has(d.object_category))return null;
  if(SKIP.test(String(d.object_type||'')))return null;
  const title=d.public_title||d.short_title;
  const price=Number(d.price_display);
  if(!title||!Number.isFinite(price)||price<=0)return null;
  const images=[...new Set((Array.isArray(d.images)?d.images:[]).map(i=>i&&absImg(i.url_listing_search||i.url_m||i.url)).filter(Boolean))].slice(0,40);
  if(!images.length)return null;
  const rooms=parseFloat(d.number_of_rooms);
  const area=d.surface_living||d.space_display;
  const specs=[Number.isFinite(rooms)&&rooms>0?rooms+' rooms':null,area?area+' m²':null,String(d.object_type||'').toLowerCase().replace(/_/g,' ')||null].filter(Boolean).slice(0,5);
  const agency=d.agency&&d.agency.name?String(d.agency.name):'Flatfox advertiser';
  return{
    url:HOST+d.url,
    title:String(title),
    transaction:rent?'rent':'buy',
    location:String(d.public_address||[d.zipcode,d.city].filter(Boolean).join(' ')||'Switzerland'),
    priceText:fmt(price)+(rent?' / month':''),
    specs,
    images,
    source:'Flatfox / '+agency,
    advertiserRole:'listing platform',
    checkedAt:new Date().toISOString(),
    freshnessWarning:rent?'Source-advertised rental on Flatfox. Current vacancy, service charges and full tenancy costs are not independently confirmed.':'Source-advertised home for sale on Flatfox. Current sale status, buyer fees, taxes, title and full acquisition costs are not independently confirmed. Asking price is not a valuation or an offer.'
  };
}
export async function search(cityKey,offerType){
  const cfg=CITIES[cityKey];if(!cfg)throw Error('Unknown city');
  const rent=offerType!=='SALE';
  const [s,w,n,e]=cfg.bbox;
  const pins=await get('/api/v1/pin/?north='+n+'&south='+s+'&east='+e+'&west='+w+'&offer_type='+offerType+'&max_count=200');
  const ids=[...new Set((Array.isArray(pins)?pins:[]).map(p=>p&&p.pk).filter(Number.isInteger))].slice(0,36);
  if(!ids.length)throw Error('No listings in source');
  const listings=[];
  for(let i=0;i<ids.length&&listings.length<8;i+=3){
    const part=await Promise.all(ids.slice(i,i+3).map(pk=>get('/api/v1/public-listing/'+pk+'/?expand=images').catch(()=>null)));
    for(const d of part){const l=normalize(d,rent);if(l){listings.push(l);if(listings.length>=8)break}}
  }
  if(!listings.length)throw Error('No residential listings');
  return{
    city:cfg.name,
    sourceIndex:HOST+'/',
    discoveryMode:'Residential '+(rent?'rental':'sale')+' listings discovered from the public Flatfox API within the '+cfg.name+' map area. One marketplace, a bounded map area and a bounded first page, not whole-city or whole-web coverage.',
    listings
  };
}
