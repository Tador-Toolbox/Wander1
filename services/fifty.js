// 50 Best Discovery (the50.com/discovery) — restaurants picked by The World's 50 Best, per town.
// Pages are plain HTML: /discovery/Establishments/<Country>/<Town>/<Name>.html
// Town list from the site search (search-results.html?town=…) or the sitemap; each page read once, matched to Google, cached 30 days.
const mongoose = require('mongoose');
const BASE = 'https://www.the50.com';
const HDRS = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Accept-Language': 'en' };
const cacheSchema = new mongoose.Schema({ key: { type: String, unique: true }, items: Array, at: Date });
const GuideCache = mongoose.models.GuideCache || mongoose.model('GuideCache', cacheSchema);
const MONTH = 30 * 864e5;
const dec = s => String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#0?39;|&#8217;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-');

let sitemapLinks = null, sitemapAt = 0;
async function townLinks(town, trace) {
  const t = norm(town), re = /href="(\/discovery\/Establishments\/[^"/]+\/([^"/]+)\/[^"/]+\.html)"/g, out = new Set();
  try {
    const r = await fetch(`${BASE}/discovery/search-results.html?town=${encodeURIComponent(town)}`, { headers: HDRS });
    trace.push(`search HTTP ${r.status}`);
    if (r.ok) { const h = await r.text(); let m; while ((m = re.exec(h))) if (norm(m[2]) === t) out.add(m[1]); }
  } catch (e) { trace.push('search error ' + e.message); }
  if (out.size < 3) { // the site search may fill in with JavaScript → the sitemap lists every venue
    if (!sitemapLinks || Date.now() - sitemapAt > MONTH) {
      try {
        const r = await fetch(`${BASE}/discovery/sitemap`, { headers: HDRS });
        trace.push(`sitemap HTTP ${r.status}`);
        const h = r.ok ? await r.text() : '';
        sitemapLinks = []; let m; const re2 = /(\/discovery\/Establishments\/[^"/<\s]+\/([^"/<\s]+)\/[^"/<\s]+\.html)/g;
        while ((m = re2.exec(h))) sitemapLinks.push([m[1], m[2]]);
        sitemapAt = Date.now();
        trace.push(`sitemap ${sitemapLinks.length} venues`);
      } catch (e) { trace.push('sitemap error ' + e.message); }
    }
    (sitemapLinks || []).forEach(([u, tw]) => { if (norm(tw) === t) out.add(u); });
  }
  trace.push(`${out.size} venues in ${town}`);
  return [...out].slice(0, 60);
}

async function readVenue(path) {
  const r = await fetch(BASE + path, { headers: HDRS });
  if (!r.ok) return null;
  const h = await r.text();
  const name = dec((h.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1]);
  const og = (h.match(/<meta property="og:title" content="([^"]+)"/) || [])[1] || '';
  const type = /-Bar-/i.test(og) ? 'bar' : /-Restaurant-/i.test(og) ? 'restaurant' : (/cocktail/i.test(h.slice(0, 20000)) ? 'bar' : 'restaurant');
  const address = dec((h.match(/<p class="location"[^>]*>([\s\S]*?)<\/p>/) || [])[1]);
  const price = dec((h.match(/<li class="avg-price[^"]*"[^>]*>([\s\S]*?)<\/li>/) || [])[1]);
  const lng = parseFloat((h.match(/!2d(-?\d+\.\d+)/) || [])[1]), lat = parseFloat((h.match(/!3d(-?\d+\.\d+)/) || [])[1]);
  return name ? { name, type, address, price, url: BASE + path, lat: isFinite(lat) ? lat : null, lng: isFinite(lng) ? lng : null } : null;
}

async function google(v, key) {
  try {
    const bias = v.lat != null ? `&location=${v.lat},${v.lng}&radius=2000` : '';
    const d = await (await fetch(`https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(v.name + ' ' + (v.address || ''))}${bias}&key=${key}`)).json();
    const r = (d.results || [])[0];
    if (r) Object.assign(v, { placeId: r.place_id, lat: r.geometry.location.lat, lng: r.geometry.location.lng, rating: r.rating || null, reviews: r.user_ratings_total || 0, closed: r.business_status === 'CLOSED_PERMANENTLY', gaddress: r.formatted_address || '' });
  } catch (e) { /* keep the page's own data */ }
  return v;
}

/** 50 Best Discovery venues in a town → [{name,type,address,price,url,placeId,lat,lng,rating,reviews}] */
async function town(townName, key) {
  const k = 'fifty:' + norm(townName);
  const c = await GuideCache.findOne({ key: k }).lean().catch(() => null);
  if (c && Date.now() - new Date(c.at).getTime() < MONTH) return c.items || [];
  const trace = [];
  const links = await townLinks(townName, trace);
  const items = []; let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < links.length) {
      const p = links[next++];
      try { const v = await readVenue(p); if (v) items.push(await google(v, key)); } catch (e) { trace.push('page error ' + e.message); }
    }
  }));
  console.log(`[fifty] ${townName}: ${trace.join(' | ')} → ${items.length} read`);
  if (items.length) await GuideCache.updateOne({ key: k }, { key: k, items, at: new Date() }, { upsert: true }).catch(() => {});
  return items;
}

module.exports = { town };
