// Extra restaurant sources next to the MICHELIN Guide, cross-checked with Google.
//  • Boa Cama Boa Mesa (Expresso, Portugal) — curated city lists, matched to Google once and cached in the DB
//  • Google local favourites — highly rated, many reviews, not a chain
const mongoose = require('mongoose');

// Boa Cama Boa Mesa picks per city (from the guide's yearly selection; Porto list via portugalexpert.de)
const BCBM = {
  porto: ['Casa de Chá da Boa Nova', 'Grade', 'Ammar - Restaurante', 'Esquina do Avesso', 'Toupeirinho', 'Marisqueira Antiga', 'O Gaveto',
    'Vila Foz Hotel & Spa', 'Ichiban Restaurante Japonês', 'Cafeína', 'Terra Restaurant', 'Pedro Lemos', 'Auge Porto', 'IKEDA - Japanese Cuisine',
    'Semea by Euskalduna', 'Antiqvvm', 'Emotivo Restaurante', 'Oficina', 'Solar Moinho de Vento', 'Mind the Glass', 'Belos Aires Restaurante', 'Mito',
    'BOA-BAO', 'Brasão Aliados', 'Le Monument', 'Elemento', 'Real by Casa da Calçada', 'O Rápido', 'Cozinha das Flores', 'MISTU', 'Sagardi Porto',
    'Taberna Dos Mercadores', 'SHIKO - Tasca Japonesa', 'Blind Restaurante', 'Almeja', 'Gruta', 'O Buraco', 'Apego Restaurante', 'Euskalduna Studio',
    'Atrevo', 'A Cozinha do Manel', 'Enoteca 17•56 - Real Companhia Velha', 'Vinum', 'The Yeatman', 'Vinha restaurante', 'Stramuntana Gaia']
};
const BCBM_CENTER = { porto: { lat: 41.1496, lng: -8.6109 } };

const cacheSchema = new mongoose.Schema({ key: { type: String, unique: true }, items: Array, at: Date });
const GuideCache = mongoose.models.GuideCache || mongoose.model('GuideCache', cacheSchema);

const km = (a, b) => { const dx = (a.lat - b.lat) * 111, dy = (a.lng - b.lng) * 111 * Math.cos(a.lat * Math.PI / 180); return Math.sqrt(dx * dx + dy * dy); };

async function textSearch(q, near, key) {
  const u = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(q)}&location=${near.lat},${near.lng}&radius=20000&key=${key}`;
  const d = await (await fetch(u)).json();
  return d.results || [];
}

/** Boa Cama Boa Mesa places within maxKm of the point (matched on Google, cached) */
async function bcbmAround(lat, lng, maxKm, key) {
  const out = [];
  for (const city of Object.keys(BCBM)) {
    if (km({ lat, lng }, BCBM_CENTER[city]) > maxKm + 25) continue;
    let doc = await GuideCache.findOne({ key: 'bcbm:' + city }).lean().catch(() => null);
    if (!doc || !(doc.items || []).length) {
      const items = [];
      let next = 0; const names = BCBM[city];
      await Promise.all(Array.from({ length: 6 }, async () => {
        while (next < names.length) {
          const name = names[next++];
          try {
            const r = (await textSearch(name + ' ' + city, BCBM_CENTER[city], key))
              .find(x => x.geometry && km(BCBM_CENTER[city], x.geometry.location) < 30);
            if (r) items.push({ name: r.name, guideName: name, placeId: r.place_id, lat: r.geometry.location.lat, lng: r.geometry.location.lng,
              address: r.formatted_address || '', rating: r.rating || null, reviews: r.user_ratings_total || 0, closed: r.business_status === 'CLOSED_PERMANENTLY' });
          } catch (e) { /* skip */ }
        }
      }));
      await GuideCache.updateOne({ key: 'bcbm:' + city }, { key: 'bcbm:' + city, items, at: new Date() }, { upsert: true }).catch(() => {});
      console.log(`[restaurants] Boa Cama Boa Mesa ${city}: ${items.length}/${names.length} matched on Google`);
      doc = { items };
    }
    doc.items.forEach(x => { if (!x.closed && km({ lat, lng }, x) <= maxKm) out.push(x); });
  }
  return out;
}

const CHAINS = /\b(mcdonald|burger king|kfc|starbucks|subway|pizza hut|domino|telepizza|h3|vitaminas|taco bell|five guys|wok to walk|nando|hard rock|tgi|vapiano|sushi shop|honorato)\b/i;
/** Google local favourites: ★4.5+ with 300+ reviews, not a chain (2 result pages) */
async function googleFavourites(lat, lng, radiusM, key) {
  const out = []; let token = '';
  for (let page = 0; page < 2; page++) {
    const u = `https://maps.googleapis.com/maps/api/place/nearbysearch/json?location=${lat},${lng}&radius=${radiusM}&type=restaurant${token ? '&pagetoken=' + token : ''}&key=${key}`;
    if (token) await new Promise(r => setTimeout(r, 2000)); // Google needs a moment before the next page is ready
    const d = await (await fetch(u)).json().catch(() => ({}));
    (d.results || []).forEach(r => {
      if ((r.rating || 0) >= 4.5 && (r.user_ratings_total || 0) >= 300 && !CHAINS.test(r.name) && r.business_status !== 'CLOSED_PERMANENTLY')
        out.push({ name: r.name, placeId: r.place_id, lat: r.geometry.location.lat, lng: r.geometry.location.lng, address: r.vicinity || '',
          rating: r.rating, reviews: r.user_ratings_total, price: r.price_level ? '€'.repeat(r.price_level) : '' });
    });
    token = d.next_page_token; if (!token) break;
  }
  return out;
}

/** Search by what you feel like ("ramen", "vegan"): Google text search near the point, well rated only (★4.4+, 100+ reviews) */
async function googleSearch(q, lat, lng, radiusM, key) {
  const out = []; let token = '';
  for (let page = 0; page < 2; page++) {
    const u = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(q + ' restaurant')}&location=${lat},${lng}&radius=${radiusM}${token ? '&pagetoken=' + token : ''}&key=${key}`;
    if (token) await new Promise(r => setTimeout(r, 2000));
    const d = await (await fetch(u)).json().catch(() => ({}));
    (d.results || []).forEach(r => {
      if (!r.geometry || km({ lat, lng }, r.geometry.location) * 1000 > radiusM * 1.5) return;
      if ((r.rating || 0) >= 4.4 && (r.user_ratings_total || 0) >= 100 && !CHAINS.test(r.name) && r.business_status !== 'CLOSED_PERMANENTLY')
        out.push({ name: r.name, placeId: r.place_id, lat: r.geometry.location.lat, lng: r.geometry.location.lng, address: r.formatted_address || '',
          rating: r.rating, reviews: r.user_ratings_total, price: r.price_level ? '€'.repeat(r.price_level) : '' });
    });
    token = d.next_page_token; if (!token) break;
  }
  return out;
}

/** TheFork restaurants (imported from the browser export) within maxKm of the point */
async function theforkAround(lat, lng, maxKm) {
  const docs = await GuideCache.find({ key: /^thefork:/ }, { items: 1 }).lean().catch(() => []);
  const out = [];
  docs.forEach(d => (d.items || []).forEach(x => { if (km({ lat, lng }, x) <= maxKm) out.push(x); }));
  return out;
}

/** Kids: Google Places (New) knows "good for children" and "menu for children" — falls back to a plain text search */
async function kidsSearch(lat, lng, radiusM, key) {
  const out = [];
  try {
    const r = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.location,places.formattedAddress,places.rating,places.userRatingCount,places.goodForChildren,places.menuForChildren,places.priceLevel,places.businessStatus' },
      body: JSON.stringify({ textQuery: 'family friendly restaurant kids menu', includedType: 'restaurant', maxResultCount: 20,
        locationBias: { circle: { center: { latitude: lat, longitude: lng }, radius: Math.min(radiusM, 50000) } } })
    });
    const d = await r.json();
    if (!r.ok) throw new Error('Places New ' + r.status + ' ' + ((d.error && d.error.message) || '').slice(0, 100));
    (d.places || []).forEach(p => {
      if (p.businessStatus === 'CLOSED_PERMANENTLY' || CHAINS.test(p.displayName && p.displayName.text || '')) return;
      if (!(p.goodForChildren || p.menuForChildren)) return;           // only places Google says are good for kids
      if ((p.rating || 0) < 4.2 || (p.userRatingCount || 0) < 50) return;
      out.push({ name: p.displayName.text, placeId: p.id, lat: p.location.latitude, lng: p.location.longitude, address: p.formattedAddress || '',
        rating: p.rating, reviews: p.userRatingCount, kidsMenu: !!p.menuForChildren, kidsOk: !!p.goodForChildren });
    });
    console.log(`[restaurants] kids (Places New): ${(d.places || []).length} found, ${out.length} good for kids`);
  } catch (e) {
    console.log('[restaurants] kids fallback:', e.message);
    (await googleSearch('family friendly kids menu', lat, lng, radiusM, key)).forEach(x => out.push({ ...x, kidsOk: true, kidsGuess: true }));
  }
  return out;
}

module.exports = { bcbmAround, googleFavourites, googleSearch, kidsSearch, theforkAround, km, GuideCache };
