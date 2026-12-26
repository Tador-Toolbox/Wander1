const router = require('express').Router();

// Robust JSON extraction
function extractJSON(text) {
  if (!text) return null;
  // Strip markdown code blocks (with or without newline)
  const stripped = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
  try { return JSON.parse(stripped); } catch {}
  const s = stripped.indexOf('{'), e = stripped.lastIndexOf('}');
  if (s >= 0 && e > s) { try { return JSON.parse(stripped.slice(s, e + 1)); } catch {} }
  return null;
}

/* ─────────────────────────────────────────
   GOOGLE PLACES HELPERS
───────────────────────────────────────── */
// center {lat,lng}: bias the search there and DROP results farther than maxKm (stops "VOID Athens" → VOID Bangkok)
function kmBetween(a, b) {
  const dx = (a.lat - b.lat) * 111, dy = (a.lng - b.lng) * 111 * Math.cos(a.lat * Math.PI / 180);
  return Math.sqrt(dx * dx + dy * dy);
}
async function searchGooglePlaces(query, apiKey, center, maxKm = 60) {
  try {
    const bias = center && center.lat != null ? `&location=${center.lat},${center.lng}&radius=30000` : '';
    const url = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(query)}${bias}&key=${apiKey}`;
    const r = await fetch(url);
    const d = await r.json();
    let out = d.results || [];
    if (bias) {
      const far = out.filter(p => p.geometry && kmBetween(center, p.geometry.location) > maxKm);
      if (far.length) console.log('[places] dropped far results for', query, '→', far.map(p => p.name + ' (' + (p.formatted_address || '').split(',').slice(-1)[0].trim() + ')').join('; '));
      out = out.filter(p => !p.geometry || kmBetween(center, p.geometry.location) <= maxKm);
    }
    return out;
  } catch (e) { console.error('Places search error:', e.message); return []; }
}

async function getPlaceDetails(placeId, apiKey) {
  try {
    const fields = 'name,formatted_address,rating,opening_hours,photos,price_level,geometry,url,website';
    const url = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${placeId}&fields=${fields}&key=${apiKey}`;
    const r = await fetch(url);
    const d = await r.json();
    return d.result || null;
  } catch { return null; }
}

function isOpenToday(openingHours) {
  // Returns true if venue has ANY opening period today (handles clubs opening late)
  if (!openingHours) return true; // unknown = include
  if (!openingHours.periods) return openingHours.open_now !== false;
  const today = new Date().getDay(); // 0=Sun..6=Sat
  return openingHours.periods.some(p => p.open?.day === today);
}

function isOpenOnWeekend(openingHours) {
  if (!openingHours) return true;
  if (!openingHours.periods) return true;
  return openingHours.periods.some(p => p.open?.day === 5 || p.open?.day === 6);
}

function getNextWeekendDates() {
  const now = new Date();
  const day = now.getDay();
  const daysToFri = day <= 5 ? 5 - day : 6;
  const fri = new Date(now); fri.setDate(now.getDate() + daysToFri);
  const sat = new Date(fri); sat.setDate(fri.getDate() + 1);
  const fmt = d => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  return { friday: fmt(fri), saturday: fmt(sat), daysToFri };
}

function getPhotoUrl(photos, apiKey) {
  if (!photos?.length) return null;
  return `https://maps.googleapis.com/maps/api/place/photo?maxwidth=600&photo_reference=${photos[0].photo_reference}&key=${apiKey}`;
}

function getPriceLabel(level) {
  return ['', 'Budget', 'Mid-range', 'Upscale', 'Fine dining'][level] || '';
}

/* ─────────────────────────────────────────
   AI HELPER — DeepSeek → Gemini → Claude
───────────────────────────────────────── */
async function callAI(prompt, maxTokens = 2000) {
  const deepseekKey  = process.env.DEEPSEEK_API_KEY;
  const geminiKey    = process.env.GEMINI_API_KEY;
  const anthropicKey = process.env.ANTHROPIC_API_KEY;

  // 1️⃣ Try DeepSeek first (free tier — 5M tokens on signup)
  if (deepseekKey) {
    try {
      const r = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${deepseekKey}`
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [{ role: 'user', content: prompt }],
          max_tokens: maxTokens,
          temperature: 0.7
        })
      });
      const d = await r.json();
      if (d.error) {
        console.log('DeepSeek failed:', d.error.message);
      } else {
        const text = d.choices?.[0]?.message?.content || '';
        if (text) { console.log('✅ DeepSeek used'); return text; }
      }
    } catch(e) { console.log('DeepSeek error:', e.message); }
    console.log('DeepSeek unavailable, trying Gemini...');
  }

  // 2️⃣ Try Gemini second
  if (geminiKey) {
    const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.0-flash-lite'];
    for (const model of models) {
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.7, maxOutputTokens: maxTokens }
          })
        });
        const d = await r.json();
        if (d.error) { console.log('Gemini', model, 'failed:', d.error.message); continue; }
        const text = d.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (text) { console.log('✅ Gemini model used:', model); return text; }
      } catch(e) { console.log('Gemini error:', e.message); }
    }
    console.log('Gemini unavailable, falling back to Claude...');
  }

  // 3️⃣ Fall back to Claude
  if (!anthropicKey) throw new Error('No AI key available. Add DEEPSEEK_API_KEY at platform.deepseek.com');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] })
  });
  const d = await r.json();
  if (d.type === 'error') {
    if (d.error?.type === 'rate_limit_error') throw new Error('Too many requests — please wait 30 seconds and try again.');
    throw new Error(d.error?.message || 'AI error');
  }
  console.log('✅ Claude fallback used');
  return d.content?.filter(b => b.type === 'text').map(b => b.text).join('') || '';
}

const callGemini = callAI;

const auth   = require('../middleware/auth');
const Trip   = require('../models/Trip');
const Place  = require('../models/Place');

/* ─────────────────────────────────────────
   TAG CATEGORY MAP
   Groups related tags so one bad rating at
   one place doesn't penalise the whole category
───────────────────────────────────────── */
const TAG_CATEGORIES = {
  coffee:    ['coffee','specialty-coffee','cafe','espresso','latte','cappuccino'],
  food:      ['food','street-food','restaurant','dining','brunch','breakfast','lunch','dinner','local-food'],
  fineDining:['fine-dining','michelin','omakase','tasting-menu','wagyu','steak','beef'],
  japanese:  ['japanese','sushi','ramen','izakaya','yakitori','tempura','anime','manga','japan'],
  nature:    ['nature','hiking','mountains','forest','waterfall','national-park','outdoor','trekking'],
  beach:     ['beach','ocean','sea','snorkeling','surfing','island','coast'],
  nightlife: ['nightlife','night-club','dancing','club','dj','rave'],
  bar:       ['bar','cocktails','wine-bar','craft-beer','pub','drinks','whiskey'],
  culture:   ['culture','museum','gallery','art','history','heritage','temple','church','monument'],
  shopping:  ['shopping','market','boutique','luxury','vintage','mall','bazaar'],
  beauty:    ['beauty','spa','wellness','salon','massage','yoga','gym'],
  sports:    ['sports','football','basketball','cycling','climbing','diving','extreme'],
  social:    ['social','rooftop','brunch-spot','trendy','instagram','popular']
};

function getCategory(tag){
  const t = tag.toLowerCase().replace(/\s+/g,'-');
  for(const [cat, tags] of Object.entries(TAG_CATEGORIES)){
    if(tags.includes(t)) return cat;
  }
  return t; // use tag itself as category if no match
}

/* ─────────────────────────────────────────
   FEEDBACK LOOP
   Called after every rating change on a place
   Requires 3+ ratings in a category before
   drawing any conclusion
───────────────────────────────────────── */
async function updateFeedbackLoop(userId, tags, newRating, oldRating){
  const User = require('../models/User');
  const user = await User.findById(userId);
  if(!user) return;

  if(!user.feedbackLoop) user.feedbackLoop = { categories: new Map() };
  const cats = user.feedbackLoop.categories;

  // Get unique categories for this place's tags
  const categories = [...new Set(tags.map(getCategory))];

  for(const cat of categories){
    const current = cats.get(cat) || { totalRating:0, count:0, lastUpdated:null };

    // Subtract old rating if this is an update (not a new rating)
    if(oldRating && oldRating > 0){
      current.totalRating -= oldRating;
      current.count = Math.max(0, current.count - 1);
    }

    // Add new rating (only if it's a real rating, not clearing)
    if(newRating && newRating > 0){
      current.totalRating += newRating;
      current.count += 1;
    }

    current.lastUpdated = new Date();
    cats.set(cat, current);
  }

  user.markModified('feedbackLoop.categories');
  await user.save();
}

function buildFeedbackContext(feedbackLoop){
  if(!feedbackLoop || !feedbackLoop.categories) return '';
  const MIN_RATINGS = 3; // need at least 3 ratings to draw conclusions
  const strong = [], positive = [], negative = [], avoid = [];

  for(const [cat, data] of feedbackLoop.categories.entries()){
    if(data.count < MIN_RATINGS) continue; // not enough data yet
    const avg = data.totalRating / data.count;
    if(avg >= 4.5) strong.push(cat);
    else if(avg >= 3.5) positive.push(cat);
    else if(avg <= 1.5) avoid.push(cat);
    else if(avg <= 2.5) negative.push(cat);
    // 2.5–3.5 = neutral, ignore
  }

  if(!strong.length && !positive.length && !negative.length && !avoid.length) return '';

  let ctx = '\nUser rating patterns (based on actual visits, minimum 3 ratings per category):';
  if(strong.length)   ctx += `\n- STRONGLY loves: ${strong.join(', ')} (consistently 4.5+ stars)`;
  if(positive.length) ctx += `\n- Generally enjoys: ${positive.join(', ')} (3.5-4.5 stars average)`;
  if(negative.length) ctx += `\n- Mixed feelings about: ${negative.join(', ')} (below 2.5 average)`;
  if(avoid.length)    ctx += `\n- Tends to dislike: ${avoid.join(', ')} (consistently under 1.5 stars — weight heavily against these)`;
  ctx += '\nUse this to prioritise or deprioritise suggestions accordingly.';
  return ctx;
}

module.exports.updateFeedbackLoop = updateFeedbackLoop;

/* ─────────────────────────────────────────
   POST /api/ai/trip-plan/:tripId
───────────────────────────────────────── */
router.post('/trip-plan/:tripId', auth, async (req, res) => {
  try {
    const trip = await Trip.findOne({ _id: req.params.tripId, user: req.userId });
    if (!trip) return res.status(404).json({ error: 'Trip not found' });

    const places = await Place.find({ trip: req.params.tripId, user: req.userId })
      .select('name location address lat lng tags notes rating');

    if (!places.length) return res.status(400).json({ error: 'No places in this trip' });

    const days = Math.max(1, Math.ceil(places.length / 4));

    const placesText = places.map((p, i) => {
      const loc    = p.location || p.address || '';
      const tags   = p.tags?.length ? ` [${p.tags.join(', ')}]` : '';
      const note   = p.notes ? ` (note: ${p.notes})` : '';
      const coords = (p.lat && p.lng) ? ` (lat:${p.lat.toFixed(3)},lng:${p.lng.toFixed(3)})` : '';
      return `${i + 1}. id:${p._id} | ${p.name} — ${loc}${coords}${tags}${note}`;
    }).join('\n');

    const prompt = `You are a travel planner. Create a ${days}-day itinerary for the trip "${trip.name}".

Places (use the exact id values in your response):
${placesText}

Rules:
- Group geographically close places on the same day to minimize travel
- Max 5 places per day
- Assign a logical time slot: morning, afternoon, or evening
- If tags include restaurant, cafe, bar — schedule at a meal/evening time
- Write a short practical tip per place (1 sentence, helpful to a tourist)
- Suggest a visit duration (e.g. "1 hour", "2-3 hours")

Reply ONLY with valid JSON, no extra text, no markdown fences:
{
  "title": "short catchy trip title",
  "summary": "one sentence overview of the trip",
  "days": [
    {
      "day": 1,
      "theme": "short theme for the day (3-5 words)",
      "places": [
        {
          "placeId": "<exact id from above>",
          "name": "<place name>",
          "time": "morning|afternoon|evening",
          "duration": "X hours",
          "tip": "practical tip"
        }
      ]
    }
  ]
}`;

    const text = await callGemini(prompt);
    const plan = extractJSON(text) || {};
    res.json(plan);

  } catch (err) {
    console.error('AI trip plan error:', err);
    res.status(500).json({ error: 'Failed to generate trip plan' });
  }
});

/* ─────────────────────────────────────────
   POST /api/ai/plan-days/:tripId  (V2 "Plan by days")
   body: { startDate:'YYYY-MM-DD', days:N }
   Splits the trip's own places into real dated days (nearby places together,
   respects opening days from Google), saves it on the trip, adds weather.
───────────────────────────────────────── */
router.post('/plan-days/:tripId', auth, async (req, res) => {
  try {
    const trip = await Trip.findOne({ _id: req.params.tripId, user: req.userId });
    if (!trip) return res.status(404).json({ error: 'Trip not found' });
    const { startDate } = req.body;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate || '')) return res.status(400).json({ error: 'Pick a start date' });
    const places = await Place.find({ trip: trip._id, user: req.userId, source: { $ne: 'stay' } }).select('name location lat lng tags notes placeId status');
    const stay = await Place.findOne({ trip: trip._id, user: req.userId, source: 'stay' }).select('name location lat lng');
    if (!places.length) return res.status(400).json({ error: 'This trip has no places yet' });
    const nDays = Math.max(1, Math.min(14, parseInt(req.body.days) || Math.ceil(places.length / 4)));
    const start = new Date(startDate + 'T12:00:00Z');
    const dates = Array.from({ length: nDays }, (_, i) => new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10));
    const wd = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });

    // Opening days from Google (so a museum closed on Monday isn't put on Monday)
    const key = process.env.GOOGLE_MAPS_API_KEY;
    const DAYN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const hours = await Promise.all(places.slice(0, 30).map(async p => {
      if (!p.placeId || !key) return '';
      try {
        const d = await fetch(`https://maps.googleapis.com/maps/api/place/details/json?place_id=${p.placeId}&fields=opening_hours&key=${key}`).then(r => r.json());
        const per = d.result?.opening_hours?.periods;
        if (!per?.length || (per.length === 1 && !per[0].close)) return '';
        const open = new Set(per.map(x => x.open?.day));
        const closed = DAYN.filter((_, i) => !open.has(i));
        return closed.length ? ` (closed on ${closed.join(', ')})` : '';
      } catch { return ''; }
    }));

    const center = { lat: places.reduce((a, p) => a + (p.lat || 0), 0) / places.length, lng: places.reduce((a, p) => a + (p.lng || 0), 0) / places.length };
    const weatherP = require('../services/weather').tripWeather(center, dates).catch(() => null);

    const list = places.map((p, i) => `${i + 1}. id:${p._id} | ${p.name} — ${p.location || ''} (lat:${(p.lat || 0).toFixed(4)},lng:${(p.lng || 0).toFixed(4)})${p.tags?.length ? ' [' + p.tags.join(', ') + ']' : ''}${hours[i] || ''}${p.notes ? ' (note: ' + p.notes + ')' : ''}`).join('\n');
    const prompt = `You are a travel planner. Arrange the traveler's OWN saved places into a ${nDays}-day plan for the trip "${trip.name}".

Days:
${dates.map((d, i) => `Day ${i + 1}: ${d} (${wd(d)})`).join('\n')}

Places (use the exact id values):
${list}

${stay ? `The traveler is staying at: ${stay.name} — ${stay.location} (lat:${stay.lat.toFixed(4)},lng:${stay.lng.toFixed(4)}). Start and end each day near there when it makes sense.\n` : ''}Rules:
- Use EVERY place exactly once. Do not add new places.
- Put places that are close to each other on the same day, and order each day so the route is short (no zig-zag).
- Spread places evenly across the days.
- Never put a place on a weekday it is closed.
- Cafes/breakfast in the morning, restaurants at lunch or dinner, bars/clubs in the evening/night.
- time = morning | afternoon | evening | night. duration like "1 hour". tip = one short practical sentence.

Reply ONLY with JSON:
{"summary":"one sentence","days":[{"date":"YYYY-MM-DD","theme":"3-5 words","places":[{"id":"<id>","time":"morning","duration":"1 hour","tip":"..."}]}]}`;

    let plan = extractJSON(await callGemini(prompt, 6000)) || {};
    if (!Array.isArray(plan.days)) return res.status(500).json({ error: 'The AI could not build a plan, try again' });

    // Clean up: real ids only, each place once, add anything the AI forgot to the lightest day
    const ids = new Set(places.map(p => String(p._id))), used = new Set();
    const days = dates.map((date, i) => {
      const d = plan.days.find(x => x.date === date) || plan.days[i] || {};
      return { date, theme: String(d.theme || '').slice(0, 60), places: (d.places || []).filter(x => ids.has(String(x.id)) && !used.has(String(x.id)) && used.add(String(x.id)))
        .map(x => ({ place: x.id, time: String(x.time || '').slice(0, 20), duration: String(x.duration || '').slice(0, 30), tip: String(x.tip || '').slice(0, 200) })) };
    });
    places.filter(p => !used.has(String(p._id))).forEach(p => {
      const light = days.reduce((a, b) => (b.places.length < a.places.length ? b : a));
      light.places.push({ place: p._id, time: '', duration: '', tip: '' });
    });

    // keep any events already saved for the same nights
    const oldEv = new Map((trip.plan?.days || []).map(d => [d.date, { events: d.events || [], eventsCheckedAt: d.eventsCheckedAt }]));
    days.forEach(d => { const o = oldEv.get(d.date); if (o) { d.events = o.events; d.eventsCheckedAt = o.eventsCheckedAt; } });
    trip.startDate = dates[0];
    trip.plan = { summary: String(plan.summary || '').slice(0, 200), city: trip.plan?.city || '', days, createdAt: new Date() };
    await trip.save();
    const weather = await weatherP;
    console.log(`[ai/plan-days] ${trip.name}: ${places.length} places → ${nDays} days, weather ${weather?.kind || 'none'}`);
    res.json({ trip, weather });
  } catch (e) {
    console.error('[ai/plan-days] error', e.message);
    res.status(500).json({ error: 'Could not plan the trip, try again' });
  }
});

/* GET /api/ai/trip-weather/:tripId — weather for a saved plan */
router.get('/trip-weather/:tripId', auth, async (req, res) => {
  try {
    const trip = await Trip.findOne({ _id: req.params.tripId, user: req.userId });
    const dates = (trip?.plan?.days || []).map(d => d.date).filter(Boolean);
    if (!dates.length) return res.json({ weather: null });
    const places = await Place.find({ trip: trip._id }).select('lat lng');
    if (!places.length) return res.json({ weather: null });
    const center = { lat: places.reduce((a, p) => a + (p.lat || 0), 0) / places.length, lng: places.reduce((a, p) => a + (p.lng || 0), 0) / places.length };
    res.json({ weather: await require('../services/weather').tripWeather(center, dates) });
  } catch { res.json({ weather: null }); }
});

/* ─────────────────────────────────────────
   POST /api/ai/shopping  { area? , lat?, lng? }
   Malls, markets and shopping streets near a place.
   Markets: open days from Google hours; if Google has none, a web check (many markets run only on some days).
───────────────────────────────────────── */
router.post('/shopping', auth, async (req, res) => {
  try {
    const key = process.env.GOOGLE_MAPS_API_KEY;
    const vp = require('../services/verifyPlace');
    const area = String(req.body.area || '').trim();
    let center = req.body.lat != null ? { lat: +req.body.lat, lng: +req.body.lng } : null;
    if (!center && area) center = await vp.cityCenter(area, key);
    if (!center) return res.status(400).json({ error: 'Type an area or allow location' });
    const get = async u => { try { return await (await fetch(u)).json(); } catch { return {}; } };
    const ts = q => get(`https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(q)}&location=${center.lat},${center.lng}&radius=12000&key=${key}`).then(d => d.results || []);
    const near = (r, km = 25) => { const l = r.geometry?.location; if (!l) return false; const dx = (l.lat - center.lat) * 111, dy = (l.lng - center.lng) * 111 * Math.cos(center.lat * Math.PI / 180); return Math.sqrt(dx * dx + dy * dy) <= km; };
    const where = area ? ' in ' + area : '';
    const [malls, markets, flea] = await Promise.all([ts('shopping mall' + where), ts('market' + where), ts('flea market bazaar' + where)]);
    const MARKET_RE = /market|shuk|souk|bazaar|bazar|flea|שוק|mercado|marché|markt|mercato|αγορά|시장/i;
    const pick = (list, test, n) => { const seen = new Set(); return list.filter(r => near(r) && r.business_status !== 'CLOSED_PERMANENTLY' && test(r) && !seen.has(r.place_id) && seen.add(r.place_id)).sort((a, b) => (b.user_ratings_total || 0) - (a.user_ratings_total || 0)).slice(0, n); };
    const mallList = pick(malls, r => (r.types || []).includes('shopping_mall') || /mall|center|centre|קניון|outlet/i.test(r.name), 8);
    const marketList = pick([...markets, ...flea], r => MARKET_RE.test(r.name) && !(r.types || []).includes('supermarket') && !(r.types || []).includes('grocery_or_supermarket'), 8);

    const DAYN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const today = new Date().getDay();
    const details = id => get(`https://maps.googleapis.com/maps/api/place/details/json?place_id=${id}&fields=opening_hours,business_status&key=${key}`).then(d => d.result || {});
    const shape = async (r, kind) => {
      const d = await details(r.place_id);
      if (d.business_status === 'CLOSED_PERMANENTLY' || d.business_status === 'CLOSED_TEMPORARILY') return null;
      const per = d.opening_hours?.periods || [];
      const always = per.length === 1 && !per[0].close;
      const openDays = always ? [0, 1, 2, 3, 4, 5, 6] : [...new Set(per.map(x => x.open?.day).filter(x => x != null))].sort();
      const wt = d.opening_hours?.weekday_text || [];
      const hoursToday = wt.length ? (wt[(today + 6) % 7] || '').replace(/^[^:]+:\s*/, '') : '';
      return { kind, name: r.name, address: r.formatted_address || '', lat: r.geometry.location.lat, lng: r.geometry.location.lng, placeId: r.place_id,
        rating: r.rating || null, reviews: r.user_ratings_total || 0, openDays: openDays.length ? openDays.map(i => DAYN[i]) : null, openToday: openDays.length ? openDays.includes(today) : null, hoursToday };
    };
    let [mallOut, marketOut] = await Promise.all([Promise.all(mallList.map(r => shape(r, 'mall'))), Promise.all(marketList.map(r => shape(r, 'market')))]);
    mallOut = mallOut.filter(Boolean); marketOut = marketOut.filter(Boolean);

    // Markets Google has no hours for + famous shopping streets: one web-grounded AI check
    const noHours = marketOut.filter(m => !m.openDays);
    let streets = [];
    try {
      const gk = process.env.GEMINI_API_KEY;
      const placeLabel = area || `${center.lat.toFixed(3)},${center.lng.toFixed(3)}`;
      const prompt = `Area: ${placeLabel}.
1) For each market below, search the web: on which weekdays is it open (many markets run only on certain days)? Answer days as Sun..Sat, and a short note (e.g. "Fridays 8:00-14:00"). If permanently closed say closed:true.
${noHours.map((m, i) => `[${i}] ${m.name} — ${m.address}`).join('\n') || '(none)'}
2) Suggest up to 4 well-known SHOPPING STREETS or shopping districts in this area (not malls, not markets above), real names as on Google Maps.
Reply ONLY JSON: {"markets":[{"i":0,"days":["Fri"],"note":"","closed":false}],"streets":[{"name":"","why":"max 8 words"}]}`;
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${gk}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], tools: [{ googleSearch: {} }], generationConfig: { temperature: 0.2, maxOutputTokens: 3000 } }) });
      const dj = await r.json();
      const out = extractJSON((dj.candidates?.[0]?.content?.parts || []).map(x => x.text || '').join('')) || {};
      (out.markets || []).forEach(x => {
        const m = noHours[Number(x.i)]; if (!m) return;
        if (x.closed) { m.closed = true; return; }
        const days = (x.days || []).map(d => DAYN.find(n => String(d).toLowerCase().startsWith(n.toLowerCase()))).filter(Boolean);
        if (days.length) { m.openDays = days; m.openToday = days.includes(DAYN[today]); m.daysFromWeb = true; }
        if (x.note) m.note = String(x.note).slice(0, 80);
      });
      marketOut = marketOut.filter(m => !m.closed);
      streets = (await Promise.all((out.streets || []).slice(0, 4).map(async st => {
        const hit = (await ts(st.name + (area ? ' ' + area : ''))).find(x => near(x));
        return hit ? { kind: 'street', name: hit.name, address: hit.formatted_address || '', lat: hit.geometry.location.lat, lng: hit.geometry.location.lng, placeId: hit.place_id, why: String(st.why || '').slice(0, 60) } : null;
      }))).filter(Boolean);
    } catch (e) { console.log('[ai/shopping] web check error', e.message); }

    console.log(`[ai/shopping] ${area || 'GPS'}: ${mallOut.length} malls, ${marketOut.length} markets (${noHours.length} checked on web), ${streets.length} streets`);
    res.json({ malls: mallOut, markets: marketOut, streets, today: DAYN[today] });
  } catch (e) {
    console.error('[ai/shopping]', e.message);
    res.status(500).json({ error: 'Could not search shopping places' });
  }
});

/* ─────────────────────────────────────────
   GET /api/ai/local-name?placeId=&lat=&lng=
   Place name + address in English and in the local language (e.g. Greek in Greece) — to show a driver
───────────────────────────────────────── */
const COUNTRY_LANG = { GR:'el', CY:'el', IL:'he', KR:'ko', JP:'ja', CN:'zh-CN', TW:'zh-TW', HK:'zh-HK', TH:'th', RU:'ru', UA:'uk', BG:'bg', RS:'sr', MK:'mk', GE:'ka', AM:'hy',
  AE:'ar', SA:'ar', EG:'ar', JO:'ar', MA:'ar', TN:'ar', LB:'ar', QA:'ar', OM:'ar', BH:'ar', KW:'ar', TR:'tr', IR:'fa', IN:'hi', NP:'ne', LK:'si', BD:'bn', VN:'vi', KH:'km', LA:'lo', MM:'my',
  ID:'id', MY:'ms', PH:'fil', ES:'es', MX:'es', AR:'es', CO:'es', PE:'es', CL:'es', CU:'es', PT:'pt', BR:'pt', FR:'fr', BE:'fr', IT:'it', DE:'de', AT:'de', CH:'de', NL:'nl', PL:'pl', CZ:'cs',
  SK:'sk', HU:'hu', RO:'ro', HR:'hr', SI:'sl', SE:'sv', NO:'no', DK:'da', FI:'fi', IS:'is', EE:'et', LV:'lv', LT:'lt', AL:'sq', ME:'sr', BA:'bs', ET:'am', MN:'mn' };
router.get('/local-name', auth, async (req, res) => {
  try {
    const key = process.env.GOOGLE_MAPS_API_KEY;
    const { placeId, lat, lng } = req.query;
    const get = async u => { try { return await (await fetch(u)).json(); } catch { return {}; } };
    const det = lang => placeId
      ? get(`https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(placeId)}&fields=name,formatted_address,address_components&language=${lang}&key=${key}`).then(d => d.result || null)
      : get(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&language=${lang}&key=${key}`).then(d => d.results?.[0] || null);
    const en = await det('en');
    if (!en) return res.status(404).json({ error: 'Not found' });
    const cc = (en.address_components || []).find(c => c.types.includes('country'))?.short_name || '';
    const lang = COUNTRY_LANG[cc];
    const loc = lang ? await det(lang) : null;
    const pack = r => r ? { name: r.name || '', address: r.formatted_address || '' } : null;
    res.json({ en: pack(en), local: loc && lang ? { ...pack(loc), lang } : null, country: cc });
  } catch (e) { console.error('[ai/local-name]', e.message); res.status(500).json({ error: 'Could not load the local name' }); }
});

const cityAtCache = new Map();
/* GET /api/ai/city-at?lat=&lng= — nearest town/city name (fallback when the phone's geocoder fails) */
router.get('/city-at', auth, async (req, res) => {
  try {
    const key = process.env.GOOGLE_MAPS_API_KEY, { lat, lng } = req.query;
    if (lat == null || lng == null) return res.json({ city: '' });
    const get = async u => { try { return await (await fetch(u)).json(); } catch { return {}; } };
    const g = await get(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&language=en&key=${key}`);
    const comps = g.results?.[0]?.address_components || [];
    const pick = t => comps.find(c => c.types.includes(t))?.long_name || '';
    let city = pick('locality') || pick('postal_town') || pick('administrative_area_level_3'), country = pick('country');
    if (!city) {
      // Google's Geocoding API may be off for this key → OpenStreetMap reverse geocoding (free, English names)
      const ck = `${(+lat).toFixed(2)},${(+lng).toFixed(2)}`;
      if (cityAtCache.has(ck)) return res.json(cityAtCache.get(ck));
      try {
        const o = await (await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=10&accept-language=en`, { headers: { 'User-Agent': 'Wander1 travel app (wander1.onrender.com)' } })).json();
        const a = o.address || {};
        city = a.city || a.town || a.village || a.municipality || a.county || '';
        country = country || a.country || '';
      } catch (e) { console.log('[ai/city-at] osm error', e.message); }
      console.log('[ai/city-at] google geocode', g.status || 'error', '→ osm:', city || 'none');
      if (city) cityAtCache.set(ck, { city, country });
    }
    res.json({ city, country });
  } catch (e) { res.json({ city: '' }); }
});

/* ─────────────────────────────────────────
   POST /api/ai/coffee  { city, lat?, lng? }
   Specialty cafés from the European Coffee Trip guide for that city (Europe only),
   nearest first when a location is given.
───────────────────────────────────────── */
router.post('/coffee', auth, async (req, res) => {
  try {
    const city = String(req.body.city || '').trim();
    if (!city) return res.status(400).json({ error: 'Which city?' });
    const g = await require('../services/coffeeTrip').cityGuide(city);
    console.log(`[ai/coffee] city "${city}" → ${g.city}: ${g.found ? (g.cafes || []).length + ' cafés' : 'no guide'}${g.error ? ' (' + g.error + ')' : ''}`);
    if (!g.found) return res.json({ found: false, cafes: [], error: g.error || '', slug: g.city, debug: g.debug || '' });
    const lat = req.body.lat != null ? +req.body.lat : null, lng = req.body.lng != null ? +req.body.lng : null;
    let cafes = (g.cafes || []).map(c => ({ ...c }));
    if (lat != null) {
      cafes.forEach(c => { const dx = (c.lat - lat) * 111, dy = (c.lng - lng) * 111 * Math.cos(lat * Math.PI / 180); c.distM = Math.round(Math.sqrt(dx * dx + dy * dy) * 1000); });
      const near = cafes.filter(c => c.distM <= 4000);           // near me = within ~4 km (walk / short ride)
      if (near.length >= 3) cafes = near;
    }
    // Award winners first (newest award first), then by Google rating (more reviews breaks ties)
    const score = c => (c.rating || 0) + Math.min(c.reviews || 0, 2000) / 20000;
    if (lat != null) cafes.sort((a, b) => (b.winner ? 1 : 0) - (a.winner ? 1 : 0) || a.distM - b.distM);   // near me: award winners first, each group nearest first
    else cafes.sort((a, b) => (Number(b.winner) || 0) - (Number(a.winner) || 0) || score(b) - score(a));
    res.json({ found: true, total: cafes.length, cafes: cafes.slice(0, 25), from: g.from || '', guideCity: g.city });
  } catch (e) {
    console.error('[ai/coffee]', e.message);
    res.status(500).json({ error: 'Could not load the coffee guide' });
  }
});

/* ─────────────────────────────────────────
   POST /api/ai/liquor  { lat, lng } → nearest liquor / wine shops, nearest first, with open-now
───────────────────────────────────────── */
router.post('/liquor', auth, async (req, res) => {
  try {
    const key = process.env.GOOGLE_MAPS_API_KEY, lat = +req.body.lat, lng = +req.body.lng;
    if (!isFinite(lat) || !isFinite(lng)) return res.status(400).json({ error: 'Location needed' });
    const urls = [`type=liquor_store`, `keyword=${encodeURIComponent('wine shop')}`].map(q => `https://maps.googleapis.com/maps/api/place/nearbysearch/json?location=${lat},${lng}&rankby=distance&${q}&key=${key}`);
    const all = (await Promise.all(urls.map(u => fetch(u).then(r => r.json()).catch(() => ({}))))).flatMap(d => d.results || []);
    const seen = new Set(), km = (a, b) => { const dx = (a.lat - b.lat) * 111, dy = (a.lng - b.lng) * 111 * Math.cos(a.lat * Math.PI / 180); return Math.sqrt(dx * dx + dy * dy); };
    const shops = all.filter(p => p.business_status !== 'CLOSED_PERMANENTLY' && !seen.has(p.place_id) && seen.add(p.place_id)).map(p => ({
      name: p.name, placeId: p.place_id, lat: p.geometry.location.lat, lng: p.geometry.location.lng, address: p.vicinity || '',
      rating: p.rating || null, reviews: p.user_ratings_total || 0, openNow: p.opening_hours ? !!p.opening_hours.open_now : null,
      distM: Math.round(km({ lat, lng }, p.geometry.location) * 1000), photoRef: p.photos && p.photos[0] && p.photos[0].photo_reference
    })).sort((a, b) => a.distM - b.distM).slice(0, 20);
    console.log(`[ai/liquor] ${lat.toFixed(3)},${lng.toFixed(3)}: ${shops.length}`);
    res.json({ shops });
  } catch (e) { console.error('[ai/liquor]', e.message); res.status(500).json({ error: 'Could not search shops right now' }); }
});

/* What's special in a country — one AI guide per country+home, cached 180 days (used by /special and /build-trip) */
async function getSpecial(country, home = 'Israel', refresh = false) {
  const { GuideCache } = require('../services/restaurantSources');
    const key = 'special:' + country.toLowerCase() + ':' + home.toLowerCase();
    const hit = await GuideCache.findOne({ key }).lean();
    if (hit && hit.items && hit.items.length && !refresh && Date.now() - new Date(hit.at) < 180 * 864e5) return { ...hit.items[0], cached: true };
    const prompt = `You are a local travel expert. For a traveller from ${home} visiting ${country}, write what is special about ${country}.
Return ONLY JSON:
{"country":"${country}","currency":"EUR","mustTry":[{"name":"","what":"one short line","where":"city/region where it is best, or empty","search":"short Google Maps search to find it near you, e.g. 'pastel de nata bakery'"}],
"buy":[{"name":"","what":"one short line why it is a good souvenir","price":"≈ typical price in local currency","search":"Google Maps search, e.g. 'port wine shop'"}],
"cheaper":[{"name":"product","here":"≈ price in ${country}","home":"≈ price in ${home} in its currency","note":"short tip, e.g. which brand/shop"}],
"tips":["short practical tip about food, shopping, tax refund, bargaining or scams"]}
Rules: mustTry 6-8 dishes/drinks the country is famous for; buy 5-7 local products worth bringing home (not generic tourist junk); cheaper 4-6 items that are clearly cheaper than in ${home} (brands, wine, cosmetics, clothes, electronics…), only if really cheaper; tips 3-4. Prices are rough ranges with "≈". English only.`;
    const txt = await callAI(prompt, 2500);
    const j = extractJSON(txt);
    if (!j || !Array.isArray(j.mustTry) || !j.mustTry.length) { console.log('[ai/special] bad AI reply for', country); return null; }
    j.home = home; j.at = new Date();
    await GuideCache.updateOne({ key }, { key, items: [j], at: new Date() }, { upsert: true });
    console.log(`[ai/special] ${country} (home ${home}): ${j.mustTry.length} try, ${(j.buy || []).length} buy, ${(j.cheaper || []).length} cheaper`);
  return j;
}

/* ─────────────────────────────────────────
   POST /api/ai/special { country, home? } → what's special in a country (food, souvenirs, cheaper than home, tips)
   Written once by AI per country+home, cached 180 days in GuideCache key special:<country>:<home>
───────────────────────────────────────── */
router.post('/special', auth, async (req, res) => {
  try {
    const { GuideCache } = require('../services/restaurantSources');
    const country = String(req.body.country || '').trim().slice(0, 60), home = String(req.body.home || 'Israel').trim().slice(0, 40);
    if (!country) return res.status(400).json({ error: 'Country needed' });
    const j = await getSpecial(country, home, req.body.refresh);
    if (!j) return res.status(502).json({ error: 'AI did not answer — try again' });
    res.json(j);
  } catch (e) { console.error('[ai/special]', e.message); res.status(500).json({ error: 'Could not load this right now' }); }
});

/* POST /api/ai/swap-stop { city, date, stop:{name,type,time,lat,lng,why}, exclude:[names] } → up to 3 verified alternatives near the stop */
router.post('/swap-stop', auth, async (req, res) => {
  try {
    const city = String(req.body.city || '').slice(0, 80), st = req.body.stop || {}, date = String(req.body.date || '').slice(0, 10);
    const exclude = (Array.isArray(req.body.exclude) ? req.body.exclude : []).map(x => String(x).slice(0, 80)).slice(0, 80);
    if (!city || !st.name) return res.status(400).json({ error: 'Stop needed' });
    const TYPES = { sights: 'a sight / museum / viewpoint / landmark', food: 'a restaurant', coffee: 'a specialty coffee café', night: 'a bar or nightclub for a night out', shop: 'a shopping place (market, street, mall or shop)' };
    const kind = TYPES[st.type] || 'a place of the same kind as "' + st.name + '"';
    const prompt = `A traveler in ${city} wants a different option instead of "${st.name}" (${st.why || ''}), at ${st.time || 'the same time'}${date ? ' on ' + date : ''}.
Suggest 6 alternatives: each must be ${kind}, a real place on Google Maps, close to "${st.name}" (walking distance if possible), open at that time, and well rated.
Do NOT suggest: ${[st.name, ...exclude].join(', ')}. Never write "Michelin".
Reply ONLY JSON: {"options":[{"name":"exact place name","why":"max 10 words"}]}`;
    const j = extractJSON(await callAI(prompt, 1200)) || {};
    const vp = require('../services/verifyPlace'), km = require('../services/restaurantSources').km;
    const closed = await vp.closedList(city).catch(() => []);
    const tried = (j.options || []).filter(o => o && o.name).slice(0, 6);
    const out = (await Promise.all(tried.map(o => vp.verifyPlace({ name: o.name, city, why: o.why, date, closed, night: st.type === 'night' }).then(v => v.ok ? { ...v.place, why: o.why } : null).catch(() => null))))
      .filter(Boolean).filter((p, i, a) => a.findIndex(q => q.placeId === p.placeId) === i && !exclude.concat(st.name).some(n => String(n).toLowerCase() === String(p.name).toLowerCase()));
    if (st.lat != null) out.forEach(p => { p.distM = Math.round(km({ lat: +st.lat, lng: +st.lng }, p) * 1000); });
    const near = out.filter(p => p.distM == null || p.distM < 5000).sort((a, b) => (a.distM || 0) - (b.distM || 0)).slice(0, 3);
    console.log(`[ai/swap-stop] ${st.name} (${st.type || '?'}): AI ${tried.length}, verified ${out.length}, shown ${near.length}`);
    res.json({ options: near });
  } catch (e) { console.error('[ai/swap-stop]', e.message); res.status(500).json({ error: 'Could not find another place right now' }); }
});

/* POST /api/ai/find-near { q, lat, lng } → best-rated places for a search near you (used by "Find near me") */
router.post('/find-near', auth, async (req, res) => {
  try {
    const key = process.env.GOOGLE_MAPS_API_KEY, lat = +req.body.lat, lng = +req.body.lng, q = String(req.body.q || '').slice(0, 80);
    if (!q || !isFinite(lat) || !isFinite(lng)) return res.status(400).json({ error: 'Search and location needed' });
    const d = await fetch(`https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(q)}&location=${lat},${lng}&radius=4000&language=en&key=${key}`).then(r => r.json()).catch(() => ({}));
    const km = (a, b) => { const dx = (a.lat - b.lat) * 111, dy = (a.lng - b.lng) * 111 * Math.cos(a.lat * Math.PI / 180); return Math.sqrt(dx * dx + dy * dy); };
    const places = (d.results || []).filter(p => p.business_status !== 'CLOSED_PERMANENTLY').map(p => ({
      name: p.name, placeId: p.place_id, lat: p.geometry.location.lat, lng: p.geometry.location.lng, address: p.formatted_address || '',
      rating: p.rating || null, reviews: p.user_ratings_total || 0, openNow: p.opening_hours ? !!p.opening_hours.open_now : null,
      distM: Math.round(km({ lat, lng }, p.geometry.location) * 1000)
    })).filter(p => p.distM < 15000);
    // good ones first: rated 4.3+ with 50+ reviews, then by distance
    const good = p => (p.rating >= 4.3 && p.reviews >= 50) ? 1 : 0;
    places.sort((a, b) => good(b) - good(a) || a.distM - b.distM);
    console.log(`[ai/find-near] "${q}": ${places.length}`);
    res.json({ places: places.slice(0, 15) });
  } catch (e) { console.error('[ai/find-near]', e.message); res.status(500).json({ error: 'Could not search right now' }); }
});

/* ─────────────────────────────────────────
   POST /api/ai/michelin  { city } or { lat, lng }  → MICHELIN Guide restaurants
───────────────────────────────────────── */
router.post('/michelin', auth, async (req, res) => {
  try {
    const m = require('../services/michelin'), key = process.env.GOOGLE_MAPS_API_KEY;
    let lat = req.body.lat != null ? +req.body.lat : null, lng = req.body.lng != null ? +req.body.lng : null;
    const near = lat != null;
    const city = String(req.body.city || '').trim();
    if (!near) {
      if (!city) return res.status(400).json({ error: 'Which city?' });
      const c = await require('../services/verifyPlace').cityCenter(city, key);
      if (!c) return res.status(404).json({ error: 'City not found' });
      lat = c.lat; lng = c.lng;
    }
    let list = await m.around(lat, lng, near ? 3000 : 12000);
    if (near && list.length < 5) list = await m.around(lat, lng, 10000);
    list = list.map(r => { const dx = (r.lat - lat) * 111, dy = (r.lng - lng) * 111 * Math.cos(lat * Math.PI / 180); return { ...r, distM: Math.round(Math.sqrt(dx * dx + dy * dy) * 1000) }; });
    list.sort((a, b) => a.distM - b.distM);   // by distance only (city → from the centre)
    const total = list.length;
    list = list.slice(0, 30);
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => { while (next < list.length) await m.google(list[next++], key); }));
    list = list.filter(r => !r.closed).map(r => ({ ...r, michelin: true }));
    // More sources, cross-checked: Boa Cama Boa Mesa (Portugal) + Google local favourites (★4.5+, 300+ reviews)
    const rs = require('../services/restaurantSources');
    const q = String(req.body.q || '').trim().slice(0, 60);
    const townName = String(req.body.town || city || '').split(',')[0].trim();
    const [bc, gf, ff] = await Promise.all([
      rs.bcbmAround(lat, lng, near ? 3 : 12, key).catch(e => { console.log('[ai/michelin] bcbm', e.message); return []; }),
      (/^kids?$/i.test(q) ? rs.kidsSearch(lat, lng, near ? 3000 : 8000, key) : q ? rs.googleSearch(q, lat, lng, near ? 2500 : 6000, key) : rs.googleFavourites(lat, lng, near ? 1500 : 4000, key)).catch(e => { console.log('[ai/michelin] google', e.message); return []; }),
      townName ? require('../services/fifty').town(townName, key).catch(e => { console.log('[ai/michelin] fifty', e.message); return []; }) : []
    ]);
    const same = (a, b) => (a.placeId && b.placeId && a.placeId === b.placeId) ||
      (String(a.name).toLowerCase().slice(0, 8) === String(b.name).toLowerCase().slice(0, 8) && rs.km(a, b) < 0.06);
    const add = (x, flag) => { const hit = list.find(y => same(y, x)); if (hit) { hit[flag] = true; ['kidsMenu', 'kidsOk', 'kidsGuess'].forEach(k => { if (x[k]) hit[k] = x[k]; }); if (!hit.rating && x.rating) { hit.rating = x.rating; hit.reviews = x.reviews; } } else list.push({ ...x, rank: -1, [flag]: true }); };
    bc.forEach(x => add(x, 'bcbm'));
    // TheFork (imported): its rating on every matching place, and its best places as an extra source
    const tf = await rs.theforkAround(lat, lng, near ? 3 : 12).catch(() => []);
    const tfName = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
    const tfMatch = r => tf.find(t => rs.km(t, r) < 0.08 && (tfName(t.name).slice(0, 6) === tfName(r.name).slice(0, 6) || tfName(r.name).includes(tfName(t.name)) || tfName(t.name).includes(tfName(r.name))));
    ff.filter(x => x.type === 'restaurant' && !x.closed && x.lat != null && rs.km({ lat, lng }, x) <= (near ? 3 : 12))
      .forEach(x => add({ ...x, cuisine: '', address: x.gaddress || x.address, url: x.url }, 'fifty'));
    gf.forEach(x => add(x, q ? 'hit' : 'fav'));
    const center = { lat, lng };
    list.forEach(r => { const t = tfMatch(r); if (t) r.tf = { rating: t.rating, reviews: t.reviews, topRank: t.topRank, url: t.url, price: t.price }; });
    if (!q) tf.filter(t => (t.topRank || (t.rating >= 9.2 && t.reviews >= 200)) && !list.some(r => r.tf && r.tf.url === t.url))
      .forEach(t => list.push({ name: t.name, lat: t.lat, lng: t.lng, address: t.address, cuisine: t.cuisine, rank: -1, tf: { rating: t.rating, reviews: t.reviews, topRank: t.topRank, url: t.url, price: t.price } }));
    list.forEach(r => {
      if ((r.rating || 0) >= 4.5 && (r.reviews || 0) >= 300) r.fav = true; // Google agrees too
      r.tfTop = !!(r.tf && (r.tf.topRank || (r.tf.rating >= 9.2 && r.tf.reviews >= 200)));
      r.sources = (r.michelin ? 1 : 0) + (r.bcbm ? 1 : 0) + (r.fifty ? 1 : 0) + (r.fav ? 1 : 0) + (r.tfTop ? 1 : 0);
      r.distM = Math.round(rs.km(center, r) * 1000);
    });
    if (q) { // keep what matches the search: Google's hits, plus guide places whose cuisine or name matches
      const w = q.toLowerCase();
      list = list.filter(r => r.hit || String((r.cuisine || '') + ' ' + r.name).toLowerCase().includes(w));
    }
    // places that came only from TheFork: find them on Google for photo, Google rating and details
    list.sort((a, b) => a.distM - b.distM);
    const needG = list.slice(0, 40).filter(r => !r.placeId);   // the 40 nearest are what we show
    await Promise.all(needG.map(async r => {
      try {
        const d = await (await fetch(`https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(r.name)}&location=${r.lat},${r.lng}&radius=300&key=${key}`)).json();
        const h = (d.results || []).find(x => x.geometry && rs.km(r, x.geometry.location) < 0.15);
        if (h) Object.assign(r, { placeId: h.place_id, rating: r.rating || h.rating || null, reviews: r.reviews || h.user_ratings_total || 0, address: r.address || h.formatted_address || '' });
        if (h && (h.rating || 0) >= 4.5 && (h.user_ratings_total || 0) >= 300) r.fav = true;
      } catch (e) { /* keep TheFork data */ }
    }));
    list.forEach(r => { r.sources = (r.michelin ? 1 : 0) + (r.bcbm ? 1 : 0) + (r.fifty ? 1 : 0) + (r.fav ? 1 : 0) + (r.tfTop ? 1 : 0); });
    if (req.body.min2) list = list.filter(r => r.sources >= 2);   // ✨ only places recommended by 2+ sources
    // price level 1–4 from whichever source has it (MICHELIN words, Google €€, TheFork 1–4)
    const priceLevel = r => {
      const p = String(r.price || '');
      if (/budget|inexpensive|cheap/i.test(p)) return 1;
      if (/moderate/i.test(p)) return 2;
      if (/special|treat|bit more/i.test(p)) return 3;
      if (/spare no|expensive|luxur/i.test(p)) return 4;
      const sym = (p.match(/[€$£¥₪]/g) || []).length; if (sym) return Math.min(4, sym);
      return r.tf && r.tf.price ? Math.min(4, r.tf.price) : null;
    };
    list.forEach(r => { r.priceLevel = priceLevel(r); });
    const prices = Array.isArray(req.body.prices) ? req.body.prices.map(Number).filter(n => n >= 1 && n <= 4) : [];
    if (prices.length) list = list.filter(r => r.priceLevel == null ? false : prices.includes(r.priceLevel));
    if (req.body.smart) { // 🧠 Smart AI: one 0–100 score from every source, best 10 first
      const shrink = (v, n) => { const w = Math.min(1, Math.log10((n || 0) + 1) / 3); return 70 + (v - 70) * w; };
      const clamp = v => Math.max(0, Math.min(100, v));
      list.forEach(r => {
        const parts = [];
        if (r.rating) parts.push(shrink(clamp((r.rating - 3.5) / 1.5 * 100), r.reviews));
        if (r.tf && r.tf.rating) parts.push(shrink(clamp((r.tf.rating - 7) / 3 * 100), r.tf.reviews));
        if (r.michelin) parts.push(r.rank >= 3 ? 100 : r.rank >= 2 ? 95 : r.rank >= 1 ? 90 : r.rank > 0 ? 85 : 80);
        if (r.fifty) parts.push(85);
        if (r.bcbm) parts.push(82);
        const n = parts.length;
        r.smart = n ? Math.round(Math.min(100, parts.reduce((a, b) => a + b, 0) / n + 2 * (n - 1))) : 0;
        r.smartN = n;
      });
      list = list.filter(r => r.smart && r.distM <= (near ? 2500 : 8000)).sort((a, b) => b.smart - a.smart || a.distM - b.distM).slice(0, 10);
      // one line each: why it's recommended (best effort — list still shows without it)
      try {
        const lines = list.map((r, i) => `${i + 1}. ${r.name} — ${[r.michelin && r.award, r.fifty && '50 Best Discovery', r.bcbm && 'Boa Cama Boa Mesa', r.tf && r.tf.rating && 'TheFork ' + r.tf.rating + (r.tf.topRank ? ' (#' + r.tf.topRank + ' in town)' : ''), r.rating && 'Google ' + r.rating + ' (' + r.reviews + ')', r.cuisine].filter(Boolean).join(', ')}`).join('\n');
        const txt = await Promise.race([callAI(`For each restaurant write ONE short sentence (max 16 words) on why it is worth going, based only on these facts. Do not invent dishes. Reply ONLY JSON array of strings in the same order.\n${lines}`, 900), new Promise(r => setTimeout(() => r(''), 12000))]);
        const arr = extractJSON(txt);
        if (Array.isArray(arr)) list.forEach((r, i) => { if (typeof arr[i] === 'string') r.reason = arr[i].slice(0, 160); });
      } catch (e) { console.log('[ai/michelin] smart reasons', e.message); }
    } else {
      list.sort((a, b) => a.distM - b.distM);
      list = list.slice(0, 40);
    }
    console.log(`[ai/michelin] ${near ? 'near ' + lat.toFixed(3) + ',' + lng.toFixed(3) : city}: michelin ${total}, bcbm ${bc.length}, 50best ${ff.length} (${townName}), google favourites ${gf.length} → ${list.length}`);
    res.json({ total: list.length, michelinTotal: total, near, restaurants: list });
  } catch (e) {
    console.error('[ai/michelin]', e.message);
    res.status(500).json({ error: 'Could not load restaurants right now' });
  }
});

/* ─────────────────────────────────────────
   POST /api/ai/story/:tripId
───────────────────────────────────────── */
router.post('/story/:tripId', auth, async (req, res) => {
  try {
    const { orderedPlaceIds } = req.body;
    if (!orderedPlaceIds || orderedPlaceIds.length < 2)
      return res.status(400).json({ error: 'Need at least 2 places' });

    const trip = await Trip.findOne({ _id: req.params.tripId, user: req.userId });
    if (!trip) return res.status(404).json({ error: 'Trip not found' });

    const places = await Place.find({
      _id: { $in: orderedPlaceIds },
      user: req.userId
    }).select('name location address tags notes rating status');

    const ordered = orderedPlaceIds
      .map(id => places.find(p => p._id.toString() === id))
      .filter(Boolean);

    if (ordered.length < 2) return res.status(400).json({ error: 'Could not find enough places' });

    const placesText = ordered.map((p, i) => {
      const loc    = p.location || p.address || '';
      const tags   = p.tags?.length ? ` [${p.tags.join(', ')}]` : '';
      const note   = p.notes ? `. Personal note: "${p.notes}"` : '';
      const rating = p.rating ? ` (rated ${p.rating}/5)` : '';
      const been   = p.status === 'been' ? ' (visited)' : '';
      return `${i + 1}. ${p.name}${loc ? ' in ' + loc : ''}${tags}${rating}${been}${note}`;
    }).join('\n');

    const prompt = `You are narrating a personal travel story for someone's trip called "${trip.name}".

These are the places they visited, in order:
${placesText}

Write a short, warm, personal narration sentence for EACH place — as if you are the traveller recalling the memory.
- First person ("I", "we")
- Evocative and specific, reference the location or tags if possible
- 1-2 sentences max per place
- Natural storytelling tone, not a tour guide

Reply ONLY with valid JSON, no extra text, no markdown fences:
{
  "narrations": [
    "narration for place 1",
    "narration for place 2"
  ]
}`;

    const text = await callGemini(prompt);
    const parsed = extractJSON(text) || {};

    const story = {
      orderedPlaces: orderedPlaceIds,
      narrations: parsed.narrations || [],
      createdAt: new Date()
    };
    trip.story = story;
    await trip.save();

    res.json({ story });

  } catch (err) {
    console.error('AI story error:', err);
    res.status(500).json({ error: 'Failed to generate story' });
  }
});

module.exports = router;

/* ─────────────────────────────────────────
   POST /api/ai/build-profile
   Analyzes up to 20 uploaded images,
   extracts interests + locations, saves aiProfile to User
───────────────────────────────────────── */
router.post('/build-profile', auth, async (req, res) => {
  try {
    const { images, isOnboarding = false } = req.body;
    // images = array of { base64, mediaType, filename }
    if (!images || !images.length)
      return res.status(400).json({ error: 'No images provided' });

    const limited = images.slice(0, 20);

    // Build multi-image message for Claude Vision
    const imageContent = limited.map(img => ({
      type: 'image',
      source: { type: 'base64', media_type: img.mediaType || 'image/jpeg', data: img.base64 }
    }));

    const prompt = isOnboarding
      ? `You are a travel intelligence system analyzing a new user's personal photos to build their taste and personality profile.

Study EVERY photo intensely. For each photo consider:

FOOD & DRINK:
- What specific food is it? (sushi, wagyu, pad thai, shakshuka, pasta, burger, etc.)
- Is it street food or fine dining?
- What coffee/drink? (ice latte, espresso, black coffee, cocktail, beer, wine)
- Is it a specialty cafe or chain?

PLACES & TRAVEL:
- What type of place? (urban street, beach, mountain, jungle, desert, market, restaurant, museum, club)
- Which city/country if identifiable from signs, architecture, or landmarks?
- Urban or rural? Tourist area or local neighborhood?
- Indoor or outdoor?

SOCIAL CONTEXT:
- Is the person alone or with many people?
- Is it a big crowded nightclub with dancing or a quiet bar with conversation?
- Daytime activity or nightlife?
- Luxury/high-end or budget/local?

ACTIVITIES & INTERESTS:
- Sports? (surfing, hiking, football, gym, extreme sports)
- Arts/culture? (museums, galleries, street art, concerts)
- Nature? (specific: beach, mountains, forest, desert, waterfalls)
- Shopping? (luxury brands, local markets, vintage)
- Beauty/wellness? (spas, salons, wellness centers)

PERSONALITY SIGNALS:
- Adventurous or comfort-seeking?
- Social or solitary?
- Foodie, explorer, party person, culture lover, nature person?

CRITICAL: Only suggest venues that are CURRENTLY OPEN and OPERATING. Do NOT suggest:
- Venues that have permanently closed
- Venues that are rumored or known to have shut down
- Former venues that have been replaced by something else
If you are not confident a venue is open, skip it and suggest another.

Reply ONLY with valid JSON, no markdown, no extra text. IMPORTANT: Do not use apostrophes or special characters inside JSON string values. Use simple ASCII only:
{
  "tags": ["specialty-coffee", "wagyu", "street-food", "hiking", "nightlife", "beach", "anime", "museums"],
  "aestheticTags": ["minimalist", "high-end", "industrial", "warm-tones", "dark-moody"],  // visual aesthetic style from photos
  "summary": "A vivid one-sentence profile like: A Japan-obsessed foodie who hunts specialty coffee by day, explores local street food markets at night, and balances culture with outdoor hikes.",
  "locations": ["Tokyo", "Vietnam", "Tel Aviv beach promenade"],
  "dietaryStyle": "meat-lover|vegetarian|vegan|omnivore",
  "travelStyle": "luxury|budget|backpacker|mid-range",
  "socialStyle": "solo|social|group",
  "timeOfDay": "day-person|night-person|both"
}

Tags: 5-15 items, specific and lowercase. Use precise terms (wagyu not just beef, espresso not just coffee).`
      : `You are analyzing a person's personal photos to understand who they are and what they love.

Look at ALL the photos carefully. Extract:
1. INTERESTS & HOBBIES — what activities, foods, places, sports, passions do you see? (e.g. coffee, hiking, football, sushi, nightlife, museums, beaches, dogs, photography)
2. TRAVEL LOCATIONS — any identifiable cities, countries, landmarks, or region types (mountains, coast, jungle, urban)
3. LIFESTYLE — are they adventurous, relaxed, social, foodie, sporty, cultural?
4. GPS/LOCATION HINTS — if any photo has visible location text, signs, or recognizable landmarks, name them

Reply ONLY with valid JSON, no markdown, no extra text:
{
  "tags": ["coffee", "hiking", "beach", "street-food", "dogs"],
  "summary": "A one sentence personality summary like: Adventurous traveler who loves street food, coffee, and outdoor sports.",
  "locations": ["Vietnam", "Thailand", "Tel Aviv beach"]
}

Tags should be lowercase, 2-15 items, specific and useful for place recommendations.`;

    const text = await callGemini(prompt);
    const profile = extractJSON(text) || {};

    // Save to User
    const User = require('../models/User');
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const { answers = {} } = req.body;
    user.aiProfile = {
      tags:         profile.tags || [],
      summary:      profile.summary || '',
      locations:    profile.locations || [],
      analyzedAt:   new Date(),
      aestheticTags: profile.aestheticTags || [],
      ...(isOnboarding && {
        dietaryStyle: profile.dietaryStyle || '',
        travelStyle:  profile.travelStyle  || '',
        socialStyle:  profile.socialStyle  || '',
        timeOfDay:    profile.timeOfDay    || ''
      }),
      // Music & event preferences from questionnaire
      ...(answers.music?.length    && { musicGenres: answers.music }),
      ...(answers.goal             && { eventGoal:   answers.goal }),
      ...(answers.atmosphere       && { atmosphere:  answers.atmosphere }),
      ...(answers.soundVibe        && { soundVibe:   answers.soundVibe })
    };
    // Upload photos to Cloudinary and save URLs
    try {
      const cloudinary = require('cloudinary').v2;
      const uploadedPhotos = [];
      for (const img of images.slice(0, 20)) {
        const result = await cloudinary.uploader.upload(
          `data:${img.mediaType};base64,${img.base64}`,
          { folder: 'wandr_ai_photos', resource_type: 'image',
            transformation: [{ width: 400, height: 400, crop: 'fill', quality: 'auto' }] }
        );
        uploadedPhotos.push({ url: result.secure_url, publicId: result.public_id });
      }
      if (isOnboarding) {
        user.aiPhotos = uploadedPhotos;
      } else {
        user.aiPhotos = [...(user.aiPhotos || []), ...uploadedPhotos].slice(-20);
      }
    } catch(photoErr) {
      console.error('Photo upload error:', photoErr.message);
    }

    await user.save();
    res.json({ profile: user.aiProfile });

  } catch (err) {
    console.error('Build profile error:', err);
    res.status(500).json({ error: 'Failed to build profile' });
  }
});

/* ─────────────────────────────────────────
   GET /api/ai/profile
   Returns current user's aiProfile
───────────────────────────────────────── */
router.get('/list-models', auth, async (req, res) => {
  try {
    const geminiKey = process.env.GEMINI_API_KEY;
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${geminiKey}`);
    const d = await r.json();
    const models = (d.models||[]).filter(m=>m.supportedGenerationMethods?.includes('generateContent')).map(m=>m.name);
    res.json({ models });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/profile', auth, async (req, res) => {
  try {
    const User = require('../models/User');
    const user = await User.findById(req.userId).select('aiProfile');
    res.json({ profile: user?.aiProfile || null });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/* ─────────────────────────────────────────
   POST /api/ai/geo-suggestions
   Takes GPS coords from photos, reverse-geocodes them,
   returns suggested places to add as "been there"
───────────────────────────────────────── */
router.post('/geo-suggestions', auth, async (req, res) => {
  try {
    const { locations } = req.body; // [{lat, lng, filename}]
    if (!locations || !locations.length)
      return res.status(400).json({ error: 'No locations provided' });

    const mapsKey = process.env.GOOGLE_MAPS_API_KEY;
    if (!mapsKey) return res.status(500).json({ error: 'Maps key missing' });

    // Reverse geocode each unique location
    const unique = locations.slice(0, 10); // max 10
    const suggestions = await Promise.all(unique.map(async loc => {
      try {
        const r = await fetch(
          `https://maps.googleapis.com/maps/api/geocode/json?latlng=${loc.lat},${loc.lng}&key=${mapsKey}`
        );
        const d = await r.json();
        if (!d.results || !d.results[0]) return null;
        const result = d.results[0];
        // Find a good place name — prefer establishment/point_of_interest over street address
        const name = result.address_components.find(c =>
          c.types.includes('point_of_interest') ||
          c.types.includes('establishment') ||
          c.types.includes('premise')
        )?.long_name || result.address_components[0]?.long_name || 'Unknown Place';
        const city = result.address_components.find(c => c.types.includes('locality'))?.long_name || '';
        const country = result.address_components.find(c => c.types.includes('country'))?.long_name || '';
        return {
          name,
          location: [city, country].filter(Boolean).join(', '),
          address: result.formatted_address,
          lat: loc.lat,
          lng: loc.lng,
          filename: loc.filename
        };
      } catch { return null; }
    }));

    res.json({ suggestions: suggestions.filter(Boolean) });
  } catch (err) {
    console.error('Geo suggestions error:', err);
    res.status(500).json({ error: 'Failed to get suggestions' });
  }
});

/* ─────────────────────────────────────────
   DELETE /api/ai/profile
   Resets the user's aiProfile
───────────────────────────────────────── */
router.delete('/profile', auth, async (req, res) => {
  try {
    const User = require('../models/User');
    await User.findByIdAndUpdate(req.userId, {
      $set: { aiProfile: { tags: [], summary: '', locations: [], analyzedAt: null } }
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/* ─────────────────────────────────────────
   POST /api/ai/trip-suggest
   Uses user's AI profile to suggest places for a specific trip
───────────────────────────────────────── */
router.post('/trip-suggest', auth, async (req, res) => {
  try {
    const { tripName, tripPlaces = [], allSavedPlaces = [], visitMonth = '' } = req.body;
    if (!tripName) return res.status(400).json({ error: 'Trip name required' });

    // Load user's AI profile
    const User = require('../models/User');
    const user = await User.findById(req.userId).select('aiProfile');
    const profile = user?.aiProfile;

    if (!profile || !profile.analyzedAt)
      return res.status(400).json({ error: 'No AI profile found. Build your profile first.' });

    const alreadyHas = tripPlaces.length
      ? `The user already has these places in this trip, do NOT suggest them: ${tripPlaces.join(', ')}.`
      : '';
    // Limit saved places to top 15 to reduce token usage
    const topSavedPlaces = allSavedPlaces.slice(0, 15);

    // Build a compact summary of saved places for context
    const beenPlaces = topSavedPlaces.filter(p => p.status === 'been');
    const highRated  = topSavedPlaces.filter(p => p.rating >= 4);
    const allTags    = topSavedPlaces.flatMap(p => p.tags);
    const tagFreq    = allTags.reduce((acc, t) => { acc[t] = (acc[t]||0)+1; return acc; }, {});
    const topTags    = Object.entries(tagFreq).sort((a,b)=>b[1]-a[1]).slice(0,10).map(([t])=>t);

    // Build feedback context from user's rating patterns
    const feedbackUser = await User.findById(req.userId).select('feedbackLoop');
    const feedbackContext = buildFeedbackContext(feedbackUser?.feedbackLoop);

     const savedContext = topSavedPlaces.length ? `Top tags: ${topTags.slice(0,8).join(', ')}. Been to: ${beenPlaces.slice(0,5).map(p=>p.name).join(', ')||'none'}. Loved: ${highRated.slice(0,4).map(p=>p.name).join(', ')||'none'}.` : '';

    const seasonalNote = visitMonth
      ? `The user plans to visit in ${visitMonth}. Factor in seasonal availability, weather, and events. Avoid suggesting places that are closed or unpleasant in ${visitMonth}.`
      : '';

    // Detect if destination is in Japan
    const japanKeywords = ['japan','tokyo','osaka','kyoto','hiroshima','nara','sapporo','fukuoka','kobe','yokohama','nagoya','okinawa','hakone','nikko','kamakura','nagasaki','kanazawa'];
    const isJapan = japanKeywords.some(k => tripName.toLowerCase().includes(k));

    const prompt = `You are a travel recommendation engine.

The user is planning a trip to: "${tripName}"

Their AI taste profile (from photo analysis):
- Summary: ${profile.summary}
- Interests & tags: ${(profile.tags || []).join(', ')}
- Previously visited regions: ${(profile.locations || []).join(', ')}
${savedContext}${feedbackContext}

${alreadyHas}
${seasonalNote}

Return exactly 7 suggestions total, split as follows:

PART 1 — 8 CURATED PICKS (isGem: false, isMichelin: false):
- Must be in or near "${tripName}" destination
- Strongly match their taste profile
- Balanced mix — include at least: 2 restaurants/food spots, 1 cafe, 2 landmarks/attractions, 1 nature/outdoor spot, 1 market/shopping, 1 nightlife/bar (adjust based on their interests)
- Well-known quality places, not random tourist traps

PART 2 — 2 HIDDEN GEMS (isGem: true, isMichelin: false):
- Truly off the beaten path — places most tourists never find
- Loved by locals, not in mainstream travel guides
- Could be: a tiny family-run restaurant, a secret viewpoint, a neighborhood market, an underground bar, a little-known temple or gallery
- Must still match their taste profile

PART 3 — 1 MICHELIN OR BIB GOURMAND PICK (isMichelin: true, isGem: false):
- First choice: a REAL Michelin Bib Gourmand or Star restaurant in or near "${tripName}"
- Bib Gourmand is preferred — it means exceptional food at moderate prices
- Set michelinDistinction to exactly one of: "Bib Gourmand", "1 Star", "2 Stars", "3 Stars"
- If NO Michelin restaurant exists in this city, pick the highest-rated restaurant matching the user taste and set michelinDistinction to "Top Rated"
- The why field must mention the distinction and what makes it exceptional

For each place provide accurate real coordinates (lat/lng).

Reply ONLY with valid JSON, no markdown, no extra text:
{
  "suggestions": [
    {
      "name": "Place Name",
      "location": "City, Country",
      "lat": 12.345,
      "lng": 67.890,
      "why": "One sentence explaining why this matches their taste",
      "tags": ["coffee", "cozy", "local"],
      "isGem": false,
      "isMichelin": false,
      "michelinDistinction": "",
      "isTabelog": false
    }
  ],
  "holidays": [
    {
      "name": "Festival or Holiday Name",
      "dates": "April 13-15",
      "emoji": "🎉",
      "note": "One sentence about what it is and why it matters for a visitor"
    }
  ]
}

For holidays: include 2-5 major festivals, public holidays, or culturally significant events happening in "${tripName}" during ${visitMonth || 'the visit period'}. If visitMonth is unknown, list the 3 most iconic annual events. If there are no notable events, return an empty array.

${isJapan ? 'PART 4 — 2 JAPAN AI PICKS: Add 2 more suggestions with isTabelog:true. These are your 2 best restaurant picks for ' + tripName + ' that are highly regarded by locals. Must be REAL well-known restaurants. Match the user taste profile. No need for tabelogScore.' : ''}` ;

    let result = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const rawText = await callGemini(prompt, 8192);
      const cleanText = rawText.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
      try { result = JSON.parse(cleanText); } catch(e) {
        // Fix common issues: bad decimals, smart quotes
        try {
          const fixed = cleanText
            .replace(/[\u2018\u2019]/g, "'")
            .replace(/[\u201C\u201D]/g, '"')
            .replace(/(\d+\.)(\s*[,}\]])/g, '$10$2'); // fix trailing decimal
          result = JSON.parse(fixed);
        } catch(e2) {
          const s = cleanText.indexOf('{'), en = cleanText.lastIndexOf('}');
          if(s>=0&&en>s){ try{ result=JSON.parse(cleanText.slice(s,en+1)); }catch{} }
        }
      }
      if (result) break;
      console.log('Trip suggest attempt', attempt+1, 'failed, retrying...');
    }
    console.log('Trip suggest parsed:', result ? 'OK ('+Object.keys(result)+')' : 'NULL');

    if (!result) {
      return res.status(500).json({ error: 'Could not parse suggestions. Please try again.' });
    }

    if (!result.suggestions && Array.isArray(result)) {
      result = { suggestions: result };
    }
    if (!result.suggestions) result.suggestions = [];

    // Verify with Google Places — filter permanently closed venues
    const mapsKey = process.env.GOOGLE_MAPS_API_KEY;
    if (mapsKey && result.suggestions.length) {
      const verified = [];
      for (const place of result.suggestions) {
        try {
          // Use quoted text search for better accuracy
          const query = `"${place.name}" ${place.location}`;
          const results = await searchGooglePlaces(query, mapsKey);

          if (!results.length) {
            // Not found in Places — try Gemini web search to check if closed
            const geminiKey = process.env.GEMINI_API_KEY;
            if (geminiKey) {
              const searchRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  contents: [{ parts: [{ text: `Search: Is "${place.name}" in ${place.location} permanently closed? Answer CLOSED, OPEN, or UNKNOWN only.` }] }],
                  tools: [{ googleSearch: {} }],
                  generationConfig: { temperature: 0, maxOutputTokens: 50 }
                })
              });
              const searchData = await searchRes.json();
              const answer = (searchData.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim().toUpperCase();
              if (answer.includes('CLOSED')) {
                console.log(`Trip suggest: "${place.name}" confirmed CLOSED by web search — filtering`);
                continue;
              }
            }
            verified.push(place);
            continue;
          }

          // Check business_status of top result
          const detailRes = await fetch(`https://maps.googleapis.com/maps/api/place/details/json?place_id=${results[0].place_id}&fields=name,business_status,permanently_closed&key=${mapsKey}`);
          const detailData = await detailRes.json();
          const detail = detailData.result;

          if (detail?.business_status === 'CLOSED_PERMANENTLY' || detail?.permanently_closed) {
            console.log(`Trip suggest: "${place.name}" is CLOSED_PERMANENTLY — filtering`);
            continue;
          }

          verified.push(place);
        } catch { verified.push(place); }
      }
      console.log(`Trip suggest verified: ${verified.length}/${result.suggestions.length} open`);
      result.suggestions = verified;
    }

    // ── Fetch climate data from Open-Meteo if visitMonth is provided ──
    console.log(`Trip suggest received: visitMonth='${visitMonth}', tripName='${tripName}'`);
    if (visitMonth && mapsKey) {
      try {
        // Geocode the trip destination to lat/lng
        // Use Open-Meteo free geocoding — no API key needed
        const cleanTripName = tripName.replace(/\s*,\s*/g, ', ').trim(); // fix 'Malia , Crete' → 'Malia, Crete'
        // Use first city part for geocoding but fetch multiple results to find correct country
        const cityPart = cleanTripName.split(',')[0].trim();
        const countryPart = cleanTripName.includes(',') ? cleanTripName.split(',').slice(1).join(',').trim() : '';
        const geoRes = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cityPart)}&count=10&language=en&format=json`);
        const geoData = await geoRes.json();
        const geoResult = geoData.results?.[0];
        // Pick best result matching country/region context
        let bestResult = null;
        if (geoData.results?.length) {
          if (countryPart) {
            // Try to match country or admin region
            const lower = countryPart.toLowerCase();
            bestResult = geoData.results.find(r =>
              (r.country||'').toLowerCase().includes(lower) ||
              (r.admin1||'').toLowerCase().includes(lower) ||
              lower.includes((r.country||'').toLowerCase())
            ) || geoData.results[0];
          } else {
            bestResult = geoData.results[0];
          }
        }
        let finalLoc = bestResult ? { lat: bestResult.latitude, lng: bestResult.longitude } : null;
        console.log(`Weather geocode: ${cleanTripName} → ${JSON.stringify(finalLoc)} (${bestResult?.name}, ${bestResult?.admin1}, ${bestResult?.country})`);

        if (finalLoc) {
          const loc = finalLoc;
          // Map month name to number
          const monthMap = { january:1,february:2,march:3,april:4,may:5,june:6,july:7,august:8,september:9,october:10,november:11,december:12 };
          const monthNum = monthMap[visitMonth.toLowerCase()] || parseInt(visitMonth);

          if (monthNum >= 1 && monthNum <= 12) {
            // Use last 3 years of historical data for that month
            const year = new Date().getFullYear() - 1;
            const pad = n => String(n).padStart(2, '0');
            const startDate = `${year}-${pad(monthNum)}-01`;
            const lastDay = new Date(year, monthNum, 0).getDate();
            const endDate = `${year}-${pad(monthNum)}-${pad(lastDay)}`;

            const weatherRes = await fetch(
              `https://archive-api.open-meteo.com/v1/archive?latitude=${loc.lat}&longitude=${loc.lng}&start_date=${startDate}&end_date=${endDate}&daily=temperature_2m_max,temperature_2m_min&timezone=auto`
            );
            const weatherData = await weatherRes.json();

            console.log(`Weather Open-Meteo response keys: ${Object.keys(weatherData).join(',')}`);
            if (weatherData.daily) {
              const maxTemps = weatherData.daily.temperature_2m_max.filter(t => t !== null);
              const minTemps = weatherData.daily.temperature_2m_min.filter(t => t !== null);

              if (maxTemps.length && minTemps.length) {
                const avgMax = Math.round(maxTemps.reduce((a,b) => a+b, 0) / maxTemps.length);
                const avgMin = Math.round(minTemps.reduce((a,b) => a+b, 0) / minTemps.length);
                result.weather = {
                  month: visitMonth,
                  minC: avgMin,
                  maxC: avgMax,
                  label: `${avgMin}–${avgMax}°C`
                };
                console.log(`Weather for ${tripName} in ${visitMonth}: ${avgMin}–${avgMax}°C`);
              }
            }
          }
        } // end finalLoc
      } catch(e) {
        console.log('Weather fetch error:', e.message);
      }
    }

    res.json(result);
  } catch (err) {
    console.error('Trip suggest error:', err);
    res.status(500).json({ error: 'Failed to generate suggestions' });
  }
});

/* ─────────────────────────────────────────
   POST /api/ai/right-now
   Returns 2 personalized activity suggestions
   based on time of day, location, and user profile
───────────────────────────────────────── */
router.post('/right-now', auth, async (req, res) => {
  try {
    const { lat, lng, locationStr, timeLabel, hour } = req.body;
    const exclude = Array.isArray(req.body.exclude) ? req.body.exclude.slice(0, 40).map(String) : [];

    // Load user's AI profile for taste context
    const User = require('../models/User');
    const user = await User.findById(req.userId).select('aiProfile feedbackLoop');
    const profile = user?.aiProfile;

    const tasteContext = (profile?.tags?.length
      ? `User taste profile: ${profile.tags.join(', ')}`
      : 'No taste profile yet — suggest universally appealing ideas') + buildFeedbackContext(user?.feedbackLoop);

    const locationContext = locationStr && locationStr !== 'your current location'
      ? `User is currently in: ${locationStr}`
      : lat && lng
        ? `User coordinates: ${lat.toFixed(3)}, ${lng.toFixed(3)}`
        : 'Location unknown — give general ideas';

    const prompt = `You are a spontaneous activity advisor. Give exactly 3 ideas for what this person should do RIGHT NOW.

Current time: ${timeLabel} (hour: ${hour}:00)
${locationContext}
${tasteContext}
${exclude.length ? 'ALREADY SHOWN to the user — suggest DIFFERENT ideas and different kinds of places, never these: ' + exclude.join('; ') : ''}

Structure your 3 ideas as:
1. FOOD/DRINK — a restaurant, bar, café, or nightlife spot matching their taste
2. EXPERIENCE — an activity like karting, escape room, cooking class, cinema, bowling, skydiving, axe throwing, karaoke, arcade, laser tag, rooftop bar with a view — something exciting and out of the ordinary
3. OUTDOOR/CHILL — a park, beach, viewpoint, night walk, or relaxing spot appropriate for the time

Rules:
- All ideas must be appropriate for ${timeLabel} (don't suggest morning coffee at midnight, don't suggest clubs at 8am)
- Hour 0-5 is the middle of the night: suggest ONLY things open at this exact hour (late bars, clubs, 24/7 food, a night walk or viewpoint). Never sunrise, breakfast, or daytime activities
- Every idea must be something the person can start within the next 30 minutes
- Suggest ACTIVITY TYPES — NOT specific venue names (e.g. "karting" not "TopSpeed Kart")
- The EXPERIENCE idea should feel exciting and spontaneous — pick something genuinely fun
- Match their taste profile throughout
- searchQuery must be a GENERIC Google Maps search — never a specific venue name

Reply ONLY with valid JSON, no markdown:
{
  "ideas": [
    {
      "emoji": "🍜",
      "title": "Short catchy title (4-6 words)",
      "description": "2 sentences — what to do and why it's great right now",
      "why": "One sentence: why this matches their taste",
      "searchQuery": "generic Google Maps search (e.g. 'late night ramen Tel Aviv')",
      "type": "food"
    },
    {
      "emoji": "🏎",
      "title": "Exciting activity title",
      "description": "2 sentences description",
      "why": "Why it matches their taste",
      "searchQuery": "generic Google Maps search (e.g. 'escape room Tel Aviv')",
      "type": "experience"
    },
    {
      "emoji": "🌙",
      "title": "Chill outdoor idea",
      "description": "2 sentences description",
      "why": "Why it matches their taste",
      "searchQuery": "generic Google Maps search",
      "type": "outdoor"
    }
  ]
}`;

    const text = await callGemini(prompt);
    const result = extractJSON(text);
    if (!result) {
      console.error('Parse failed, raw:', (text||'').slice(0,300));
      return res.status(500).json({ error: 'AI response could not be parsed. Try again.' });
    }
    res.json(result);
  } catch (err) {
    console.error('Right now error:', err);
    res.status(500).json({ error: 'Failed to get ideas' });
  }
});

/* ─────────────────────────────────────────
   POST /api/ai/event-discover-gemini
   Full Google Places + Vision + Gemini flow
   Phase 1: Places API finds venues open today
   Phase 2: Gemini scores against Identity Cube
   Phase 3: Returns top 3 with concierge notes
───────────────────────────────────────── */
router.post('/event-discover', auth, async (req, res) => {
  try {
    const { locationStr = 'Tel Aviv', timeLabel = 'evening', hour = 20, dayOfWeek = 'Saturday', dateStr = '' } = req.body;
    const exclude = Array.isArray(req.body.exclude) ? req.body.exclude.slice(0, 60).map(x => String(x).toLowerCase().trim()) : [];
    const isExcluded = n => { const v = String(n || '').toLowerCase().trim(); return !!v && exclude.some(x => x && (v === x || v.includes(x) || x.includes(v))); };
    const mapsKey = process.env.GOOGLE_MAPS_API_KEY;
    // Where the user is: phone GPS, else the city centre — every venue must be near it
    let evCenter = req.body.lat != null && req.body.lng != null ? { lat: +req.body.lat, lng: +req.body.lng } : null;
    if (!evCenter) evCenter = await require('../services/verifyPlace').cityCenter(locationStr, mapsKey).catch(() => null);

    // Load Identity Cube
    const User = require('../models/User');
    const user = await User.findById(req.userId).select('aiProfile feedbackLoop');
    const profile = user?.aiProfile;
    if (!profile?.analyzedAt) return res.status(400).json({ error: 'Build your AI profile first.' });
    const ratingContext = buildFeedbackContext(user?.feedbackLoop);

    const { tags=[], summary='', musicGenres=[], eventGoal='', atmosphere='', soundVibe='', aestheticTags=[], crowdSize='' } = profile;

    // ── PHASE 1: Google Places search ──
    const queries = [];
    if (atmosphere === 'Top-Shelf') queries.push(`rooftop bar ${locationStr}`, `luxury lounge ${locationStr}`);
    else if (atmosphere === 'Electric') queries.push(`nightclub ${locationStr}`, `live music venue ${locationStr}`);
    else if (atmosphere === 'Main Street') queries.push(`local bar ${locationStr}`, `underground venue ${locationStr}`);
    else queries.push(`bar ${locationStr}`, `restaurant ${locationStr}`);

    // Music-based queries
    if (musicGenres.includes('Techno') || musicGenres.includes('Trance')) queries.push(`electronic music club ${locationStr}`);
    if (musicGenres.includes('Hip-Hop')) queries.push(`hip hop club ${locationStr}`);
    if (musicGenres.includes('Jazz')) queries.push(`jazz bar ${locationStr}`);
    if (tags.includes('fine-dining') || tags.includes('wagyu')) queries.push(`fine dining restaurant ${locationStr}`);
    if (tags.includes('coffee')) queries.push(`specialty coffee ${locationStr}`);

    // Always include disco/dance club search
    queries.push(`disco club ${locationStr}`, `dance club ${locationStr}`);

    // Run up to 5 searches in parallel
    const searchResults = await Promise.all(
      queries.slice(0, 5).map(q => searchGooglePlaces(q, mapsKey, evCenter))
    );

    // Flatten + deduplicate by place_id
    const seen = new Set();
    const allPlaces = searchResults.flat().filter(p => {
      if (seen.has(p.place_id) || isExcluded(p.name)) return false;
      seen.add(p.place_id);
      return true;
    });

    // Get details for top 12 results (includes website now)
    const detailResults = await Promise.all(
      allPlaces.slice(0, 12).map(p => getPlaceDetails(p.place_id, mapsKey))
    );

    // Filter to only venues open today
    const openToday = detailResults
      .filter(p => p && isOpenToday(p.opening_hours))
      .slice(0, 8);

    if (!openToday.length) {
      return res.status(200).json({ events: [], weekendEvents: [], message: 'No open venues found for today. Try a different time.' });
    }

    // Build venue list — include website for Instagram lookup
    const venueList = openToday.map((p, i) => ({
      index: i,
      name: p.name,
      address: p.formatted_address,
      rating: p.rating,
      priceLevel: getPriceLabel(p.price_level),
      openToday: true,
      website: p.website || '',
      photoUrl: getPhotoUrl(p.photos, mapsKey),
      mapsUrl: p.url || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.name+' '+locationStr)}`
    }));

    // ── PHASE 2: AI scores today's venues + finds Instagram handles ──
    const scoringPrompt = `You are an elite personal concierge AI. Score these venues against the user's Identity Cube and pick the TOP 3.

== IDENTITY CUBE ==
Visual Aesthetic: ${[...aestheticTags,...tags].slice(0,8).join(', ')}
Summary: "${summary}"
Music: ${musicGenres.join(', ')||'any'}
Mission/Goal: ${eventGoal||'not set'}
Atmosphere: ${atmosphere||'any'}
Sound Preference: ${soundVibe||'any'}
Crowd Size Preference: ${crowdSize||'any'} (Intimate=<200, Mid-size=200-500, Big Room=500+) — if multiple sizes listed, venue matches any of them
Crowd Size Preference: ${crowdSize||'any'}${ratingContext}

== CURRENT CONTEXT ==
Location: ${locationStr} | Time: ${timeLabel} (${hour}:00) | Day: ${dayOfWeek} | Date: ${dateStr}
All venues below are confirmed OPEN today.

== VENUES TO SCORE ==
${venueList.map(v=>'['+v.index+'] '+v.name+' | '+v.address+' | Rating: '+(v.rating||'?')+'/5 | '+v.priceLevel).join('\n')}

== SCORING RULES ==
+30pts music genre match
+25pts atmosphere match (Top-Shelf=luxury/rooftop, Electric=club/stadium, Main Street=local/underground)
+20pts mission match (Network=professional mixer, Vibe Out=social energy, Low-Key=music focused)
+15pts sound preference match
+10pts aesthetic/tag match
+15pts crowd size match (Intimate=small underground venues, Mid-size=classic clubs like Cappella/Emesh, Big Room=Haoman 17/large venues)
TIMING BOOST: Events in next 48h get 1.3x multiplier (max 100)

Pick the TOP 3 venues. For each venue, if you know their Instagram handle from your training knowledge, include it (without the @ symbol). If unsure, return empty string.

Return ONLY valid JSON:
{
  "events": [
    {
      "venueIndex": 0,
      "matchScore": 94,
      "hoursUntil": 4,
      "tags": ["rooftop", "electronic"],
      "conciergeNote": "Personal note referencing their exact taste profile",
      "instagramHandle": "venuename",
      "estimatedCapacity": 400
    }
  ]
}`;

    const aiText = await callAI(scoringPrompt);
    let scored = [];
    if (aiText) {
      const parsed = extractJSON(aiText);
      scored = parsed?.events || [];
    }

    // Fallback simple scoring
    if (!scored.length) {
      scored = venueList.slice(0,3).map((v,i) => ({
        venueIndex: v.index, matchScore: 80-i*5, hoursUntil: 6, tags: [],
        conciergeNote: `${v.name} matches your profile for a great ${timeLabel} out in ${locationStr}.`,
        instagramHandle: ''
      }));
    }

    // Merge scores with Places data
    const events = scored.slice(0,3).map(s => {
      const venue = venueList[s.venueIndex] || venueList[0];

      // Detect Instagram from venue website if Places returned it
      let instagramHandle = '';
      let websiteUrl = venue.website || '';

      if (websiteUrl.includes('instagram.com')) {
        // Website IS Instagram — extract handle from URL, don't use AI's guess
        const match = websiteUrl.match(/instagram\.com\/([^/?#]+)/);
        if (match) instagramHandle = match[1];
        websiteUrl = ''; // Don't show website button since it's just Instagram
      } else if (s.instagramHandle) {
        // Only use AI's Instagram guess if we don't have a real one from Places
        instagramHandle = s.instagramHandle;
      }

      return {
        name: venue.name,
        venueName: venue.name,
        date: dateStr,
        time: hour < 5 ? 'Tonight' : hour < 12 ? 'Morning' : hour < 17 ? 'Afternoon' : hour < 21 ? 'Evening' : 'Tonight',
        price: venue.priceLevel,
        matchScore: Math.min(100, s.matchScore||75),
        hoursUntil: s.hoursUntil||6,
        tags: s.tags||[],
        conciergeNote: s.conciergeNote||'',
        photoUrl: venue.photoUrl,
        ticketUrl: venue.mapsUrl,
        websiteUrl,
        instagramHandle,
        instagramUrl: instagramHandle ? `https://www.instagram.com/${instagramHandle}` : '',
        estimatedCapacity: s.estimatedCapacity || null,
        openConfirmed: true,
        isWeekend: false
      };
    }).sort((a,b) => b.matchScore - a.matchScore);

    // ── PHASE 3: Weekend events via AI knowledge (2 results) ──
    // Only fetch if today is Sun–Thu (weekend is coming)
    // Always fetch so user always sees weekend suggestions
    const weekendPrompt = `You are a nightlife expert for ${locationStr}.

The user is looking for the BEST club/venue events happening this coming Friday or Saturday night in ${locationStr}.

== USER TASTE PROFILE ==
Summary: "${summary}"
Music they love: ${musicGenres.join(', ')||'any'}
Atmosphere: ${atmosphere||'any'}
Tags: ${[...aestheticTags,...tags].slice(0,8).join(', ')}

== TASK ==
Suggest exactly 4 venues in ${locationStr} famous for their Friday or Saturday nights, split as:

TYPE A — 2 dedicated nightclubs/dance venues (classic clubs, electronic venues, underground warehouse clubs, rooftop club nights)
TYPE B — 2 hybrid venues (restaurants, bars, or rooftops that TRANSFORM into club nights on Friday/Saturday — think DJ sets, dancing, late-night energy. e.g. a garden restaurant with a Friday party night, a rooftop bar with weekly DJ, a bar known for its Saturday club night)

Prioritize Friday if the venue is known for it. Otherwise Saturday.
Match the user's taste profile for both types.

For each venue:
- Must be a REAL, currently operating venue in ${locationStr} as of 2025-2026
- Rate your confidence (0-100) that this venue is STILL OPEN in 2025-2026. Only include venues where you are 80%+ confident they are currently operating. If unsure, skip and suggest a different venue.
- NEVER suggest venues you know closed in recent years
- NEVER suggest any of these venues which are confirmed permanently closed: __BLACKLIST__
- Include the day it's best known for (Friday or Saturday)
- If you know their Instagram handle, include it (no @ symbol). If unsure, return empty string.
- Give a concierge note referencing the user's specific music/atmosphere taste
- matchScore 0-100 vs their profile

Return ONLY valid JSON:
{
  "weekendEvents": [
    {
      "name": "Venue Name",
      "venueName": "Venue Name",
      "address": "Address in ${locationStr}",
      "day": "Friday",
      "time": "11pm",
      "price": "₪80 / Free before midnight",
      "matchScore": 91,
      "tags": ["disco", "dance", "electronic"],
      "conciergeNote": "Personal note referencing their taste",
      "instagramHandle": "venuehandle",
      "searchQuery": "Venue Name ${locationStr}",
      "confidence": 90,
      "estimatedCapacity": 400
    }
  ]
}`;

    let weekendEvents = [];
    try {
      // Load blacklist from DB dynamically
      let blacklistStr = 'none';
      try {
        const VenueBlacklist = require('../models/VenueBlacklist');
        const blacklisted = await VenueBlacklist.find({}).lean();
        if (blacklisted.length) {
          blacklistStr = blacklisted.map(v => `"${v.venueName}"${v.city ? ' in ' + v.city : ''}`).join(', ');
        }
      } catch(e) { console.log('Blacklist load error:', e.message); }

      if (exclude.length) blacklistStr = (blacklistStr === 'none' ? '' : blacklistStr + ', ') + exclude.map(x => `"${x}"`).join(', ') + ' (already shown to the user — pick different venues)';
      const weekendPromptFinal = weekendPrompt.replace('__BLACKLIST__', blacklistStr);
      // Ask for 4 candidates so we have replacements if some are closed
      const weekendText = await callAI(weekendPromptFinal);
      const weekendParsed = extractJSON(weekendText);
      const raw = weekendParsed?.weekendEvents || [];

      // Verify each candidate against Google Places — drop closed venues
      async function verifyAndEnrich(ev) {
        let photoUrl = '', mapsUrl = '', websiteUrl = '';
        let instagramHandle = ev.instagramHandle || '';
        let verified = false;
        let notFound = false;

        try {
          // Use quoted text search for exact venue name match
          const venueType = (ev.tags||[]).some(t=>['club','nightclub','disco','dance','electronic','bar'].includes(t)) ? 'nightclub' : 'venue';
          
          // First try exact quoted search — forces Google to find THIS specific venue
          const exactQuery = `"${ev.name}" ${locationStr}`;
          let results = await searchGooglePlaces(exactQuery, mapsKey, evCenter);
          
          // If no results with quotes, fall back to unquoted search
          if (!results.length) {
            const fallbackQuery = `${ev.name} ${venueType} ${locationStr}`.trim();
            results = await searchGooglePlaces(fallbackQuery, mapsKey, evCenter);
          }

          if (!results.length) {
            console.log(`Weekend: "${ev.name}" not found in Places`);
            notFound = true;
          } else {
            // Check up to 3 results — find the one that best matches the name
            let details = null;
            for (const candidate of results.slice(0, 3)) {
              const checkUrl = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${candidate.place_id}&fields=name,business_status,permanently_closed,formatted_address,rating,opening_hours,photos,url,website,types&key=${mapsKey}`;
              const checkR = await fetch(checkUrl);
              const checkD = await checkR.json();
              const d = checkD.result;
              if (!d) continue;

              // Strict name match — normalize both, require 75% overlap
              const placeName = (d.name || '').toLowerCase().replace(/[^a-z0-9]/g,'');
              const cityWords = String(locationStr || '').toLowerCase().split(/[\s,]+/).filter(w => w.length > 2);
              const searchName = ev.name.toLowerCase().split(/[^a-z0-9]+/).filter(w => w && !cityWords.includes(w) && !['club','nightclub','bar','the','disco'].includes(w)).join('') || ev.name.toLowerCase().replace(/[^a-z0-9]/g,'');

              // Exact substring match required — one must fully contain the other
              const directMatch = placeName === searchName ||
                placeName.startsWith(searchName) || searchName.startsWith(placeName);

              // Also accept if edit distance is very small (1-2 chars different)
              // Simple check: same length ±1 and all but 1 char match
              const lenDiff = Math.abs(placeName.length - searchName.length);
              const minLen = Math.min(placeName.length, searchName.length);
              let exactMatchCount = 0;
              for (let ci = 0; ci < minLen; ci++) {
                if (placeName[ci] === searchName[ci]) exactMatchCount++;
              }
              const closeMatch = lenDiff <= 1 && exactMatchCount >= minLen - 1;

              // Reject if venue type is clearly wrong category
              const placeTypesEarly = d.types || [];
              // Reject non-nightlife venue types when searching for clubs
              const wrongCategory = ['gym','sports_complex','climbing','health','fitness_center',
                'physiotherapist','beauty_salon','hair_care','store','shopping_mall',
                'cafe','coffee','bakery','food','meal_takeaway','meal_delivery'].some(t => placeTypesEarly.includes(t));

              if ((directMatch || closeMatch) && !wrongCategory) {
                details = d;
                console.log(`Weekend: matched "${ev.name}" → "${d.name}" (types: ${placeTypesEarly.slice(0,3).join(',')})`);
                break;
              } else {
                const reason = wrongCategory ? `wrong type (${placeTypesEarly.slice(0,3).join(',')})` :
                  !directMatch && !closeMatch ? `name mismatch ("${d.name}" vs "${ev.name}")` : 'unknown';
                console.log(`Weekend: skipping "${d.name}" — ${reason}`);
              }
            }

            if (!details) {
              console.log(`Weekend: "${ev.name}" — no matching venue found in Places, marking unverified`);
              notFound = true;
            } else if (details.business_status === 'CLOSED_PERMANENTLY' || details.permanently_closed) {
              console.log(`Weekend: "${ev.name}" is CLOSED PERMANENTLY — dropping`);
              return null;
            } else {
              // Reject if Google Places thinks it's a gym/sports/climbing venue (wrong category)
              const placeTypes = details.types || [];
              const nonNightlifeTypes = ['gym','sports_complex','climbing','health','fitness_center','stadium','amusement_park'];
              const isWrongType = nonNightlifeTypes.some(t => placeTypes.includes(t));
              // Also require at least one nightlife-related type — rejects office buildings, malls, etc.
              // Must have at least bar or night_club to be considered a nightlife venue
              const hasNightlifeType = ['night_club','bar'].some(t => placeTypes.includes(t));
              // If no nightlife type but has restaurant/food, still allow (hybrid venues)
              const hasHybridType = !hasNightlifeType && ['restaurant','food'].some(t => placeTypes.includes(t));
              const isPureCommercial = !hasNightlifeType && !hasHybridType;

              if (isWrongType) {
                console.log(`Weekend: "${ev.name}" matched wrong venue type (${placeTypes.slice(0,3).join(',')}) — marking unverified`);
                notFound = true;
              } else if (isPureCommercial) {
                console.log(`Weekend: "${ev.name}" matched but looks like commercial building (${placeTypes.join(',')}) — marking unverified`);
                notFound = true;
              } else {
                verified = true;
                photoUrl = getPhotoUrl(details.photos, mapsKey);
                mapsUrl = details.url || '';
                const rawWebsite = details.website || '';
                if (rawWebsite.includes('instagram.com')) {
                  // Website IS Instagram — use it as the Instagram URL, clear website
                  const match = rawWebsite.match(/instagram\.com\/([^/?#]+)/);
                  if (match) instagramHandle = match[1]; // override AI guess with real handle
                  websiteUrl = ''; // hide website button
                } else {
                  websiteUrl = rawWebsite;
                  // Only keep AI instagram guess if no real one found
                }
              }
            }
          }
        } catch(e) {
          console.log(`Weekend Places check error for "${ev.name}":`, e.message);
          notFound = true;
        }

        // If Places couldn't verify, use Gemini Search grounding to check for closure news
        if (notFound && mapsKey) {
          try {
            const geminiKey = process.env.GEMINI_API_KEY;
            if (geminiKey) {
              const searchPrompt = `Search the web for: "${ev.name}" ${locationStr} nightclub closed permanently

Look for news articles, social media posts, or announcements about this venue closing permanently. 

Answer with ONLY one word:
- "CLOSED" if you find clear evidence (news article, official announcement, or multiple sources) that this venue permanently closed
- "OPEN" if you find evidence it is currently operating
- "UNKNOWN" if you cannot find relevant information

Do not explain. Just one word.`;

              const searchRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  contents: [{ parts: [{ text: searchPrompt }] }],
                  tools: [{ googleSearch: {} }],
                  generationConfig: { temperature: 0, maxOutputTokens: 1024 }
                })
              });
              const searchData = await searchRes.json();
              if (searchData.error) {
                console.log(`Weekend: Gemini search API error for "${ev.name}":`, searchData.error.message);
              } else {
                const candidate = searchData.candidates?.[0];
                const parts = candidate?.content?.parts || [];
                console.log(`Weekend: Gemini raw parts count: ${parts.length}, finishReason: ${candidate?.finishReason}`);
                const answer = parts.map(p => p.text || '').join('').trim().toUpperCase();
                console.log(`Weekend: Gemini web search "${ev.name}" → "${answer.slice(0,100)}"`);

                if (answer.includes('CLOSED')) {
                  console.log(`Weekend: "${ev.name}" confirmed CLOSED by web search — dropping`);
                  return null;
                }

                if (answer.includes('OPEN')) {
                  // Gemini says OPEN — try to get the real venue from Places using the search
                  // to fix name mismatches like "Jimmy's Bar" → "JIMMYWHO? Bar & Lounge"
                  try {
                    const reCheckQuery = `"${ev.name}" ${locationStr}`;
                    const reResults = await searchGooglePlaces(reCheckQuery, mapsKey, evCenter);
                    if (reResults.length) {
                      const reDetails = await getPlaceDetails(reResults[0].place_id, mapsKey);
                      if (reDetails) {
                        const reTypes = reDetails.types || [];
                        const hasNightlife = ['night_club','bar'].some(t => reTypes.includes(t));
                        const hasFood = ['restaurant','food'].some(t => reTypes.includes(t));
                        const isCommercial = !hasNightlife && !hasFood;

                        if (isCommercial) {
                          console.log(`Weekend: "${ev.name}" Gemini says OPEN but Places type is commercial (${reTypes.slice(0,3).join(',')}) — marking unverified`);
                          notFound = true;
                        } else if (reDetails.business_status === 'CLOSED_PERMANENTLY') {
                          console.log(`Weekend: "${ev.name}" Gemini says OPEN but Places says CLOSED_PERMANENTLY — dropping`);
                          return null;
                        } else {
                          // Use the real Places data — fixes name/photo/links
                          verified = true;
                          notFound = false;
                          photoUrl = getPhotoUrl(reDetails.photos, mapsKey) || photoUrl;
                          mapsUrl = reDetails.url || mapsUrl;
                          const rawWeb = reDetails.website || '';
                          if (rawWeb.includes('instagram.com')) {
                            const match = rawWeb.match(/instagram\.com\/([^/?#]+)/);
                            if (match) instagramHandle = match[1];
                            websiteUrl = '';
                          } else {
                            websiteUrl = rawWeb || websiteUrl;
                          }
                          // Use real name from Places if significantly different
                          const realName = reDetails.name || ev.name;
                          console.log(`Weekend: "${ev.name}" → confirmed OPEN, using Places name "${realName}"`);
                          ev.name = realName;
                          ev.venueName = realName;
                        }
                      }
                    }
                  } catch(e2) {
                    console.log(`Weekend: re-check error for "${ev.name}":`, e2.message);
                  }
                }
              }
            }
          } catch(e) {
            console.log(`Weekend: Gemini search error for "${ev.name}":`, e.message);
          }
        }

        return {
          name: ev.name,
          venueName: ev.venueName || ev.name,
          date: ev.day,
          time: ev.time || 'Night',
          price: ev.price || '',
          matchScore: Math.min(100, ev.matchScore || 80),
          tags: ev.tags || [],
          conciergeNote: ev.conciergeNote || '',
          photoUrl,
          ticketUrl: mapsUrl || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(ev.name+' '+locationStr)}`,
          websiteUrl,
          instagramHandle,
          instagramUrl: instagramHandle ? `https://www.instagram.com/${instagramHandle}` : '',
          estimatedCapacity: ev.estimatedCapacity || null,
          openConfirmed: verified,
          unverified: notFound,
          isWeekend: true
        };
      }

      // Filter out low confidence venues before verifying
      const confident = raw.filter(ev => (ev.confidence || 100) >= 80);
      console.log(`Weekend: ${confident.length}/${raw.length} candidates passed confidence filter`);

      // Process candidates sequentially, collect up to 2 verified/unverified
      const results = [];
      for (const ev of confident.slice(0, 4)) {
        if (results.length >= 2) break;
        const result = await verifyAndEnrich(ev);
        if (result !== null) results.push(result); // null = permanently closed, skip
      }
      weekendEvents = results;
      console.log(`Weekend events: ${weekendEvents.length} after verification (dropped ${raw.length - weekendEvents.length - (raw.length - Math.min(raw.length,4))} closed)`);

    } catch(e) {
      console.error('Weekend events error:', e.message);
    }

    const vc = require('../services/venueCapacity');
    const notShown = list => (list || []).filter(e => !isExcluded(e.name) && !isExcluded(e.venueName));
    const [evOut, wkOut] = await Promise.all([vc.enrichEvents(notShown(events), locationStr), vc.enrichEvents(notShown(weekendEvents), locationStr)]);
    res.json({ events: evOut, weekendEvents: wkOut });

  } catch (err) {
    console.error('Event discover error:', err.message);
    if (global.logError) await global.logError(err, req, 500);
    res.status(500).json({ error: 'Failed to discover events. Try again.' });
  }
});

/* ─────────────────────────────────────────
   POST /api/ai/event-discover-claude (kept for reference)
   Original Claude + web_search version
───────────────────────────────────────── */
router.post('/event-discover-claude', auth, async (req, res) => {
  try {
    const { locationStr, timeLabel, hour, dayOfWeek, dateStr, lat, lng } = req.body;

    // Load full Identity Cube from DB
    const User = require('../models/User');
    const user = await User.findById(req.userId).select('aiProfile feedbackLoop');
    const profile = user?.aiProfile;

    if (!profile?.analyzedAt)
      return res.status(400).json({ error: 'Build your AI profile first to use Event Discover.' });

    // ── PHASE 1: Build Identity Cube ──
    const aestheticTags  = profile.aestheticTags || profile.tags || [];
    const musicGenres    = profile.musicGenres || [];
    const eventGoal      = profile.eventGoal || '';
    const atmosphere     = profile.atmosphere || '';
    const soundVibe      = profile.soundVibe || '';
    const interests      = profile.tags || [];
    const summary        = profile.summary || '';
    const locations      = profile.locations || [];

    // Time context
    const now = new Date();
    const deadline48h = new Date(now.getTime() + 48 * 60 * 60 * 1000);

    // ── PHASE 2+3+4: Claude with web_search finds AND scores events ──
    const prompt = `You are an elite personal concierge AI for a discerning traveler.

== IDENTITY CUBE ==
Visual Aesthetic Tags: ${aestheticTags.slice(0,8).join(', ')}
Personality Summary: "${summary}"
Interests & Hobbies: ${interests.join(', ')}
Music Genres: ${musicGenres.join(', ') || 'not specified'}
Event Mission: ${eventGoal || 'not specified'}
Atmosphere Preference: ${atmosphere || 'not specified'}
Sound/Audio Preference: ${soundVibe || 'not specified'}
Previously Visited: ${locations.join(', ')}

== CURRENT CONTEXT ==
Location: ${locationStr}
Date & Time: ${dateStr}, ${timeLabel} (${hour}:00), ${dayOfWeek}
Next 48h deadline: ${deadline48h.toLocaleDateString('en-GB', {weekday:'short', day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'})}

== YOUR TASK ==
1. SEARCH the web for real events happening in ${locationStr} in the next 7 days. Look for:
   - Nightlife events, club nights, DJ sets matching their music taste
   - Networking events, business mixers (if Goal = Network)
   - Rooftop bars, lounges, fine dining (if Atmosphere = Top-Shelf)
   - Underground/boutique venues (if Atmosphere = Main Street)
   - Live music, concerts, acoustic sessions (based on Sound preference)
   Use search queries like: "events ${locationStr} this weekend", "${musicGenres[0]||'music'} event ${locationStr}", "nightlife ${locationStr} ${dayOfWeek}"

2. VERIFY each event/venue is open — only include events that:
   - Have confirmed future dates (not past events)
   - The venue is known to be operating (not permanently closed)
   - If unsure about opening status, skip it and find another
   Search specifically for "open" venues and upcoming events only.

3. SCORE each found event against the Identity Cube (0-100%):
   - +30pts: matches their music genre
   - +25pts: matches their atmosphere preference (Top-Shelf/Electric/Main Street)  
   - +20pts: matches their event goal (Network/Vibe/Low-Key)
   - +15pts: matches sound preference (Background/Front&Center/Acoustic)
   - +10pts: matches aesthetic/vibe tags

4. TIMING RULE:
   - Events in next 48h: boost score by 1.5x (max 100%)
   - Events 3-7 days out: only include if score >= 95% (Unmissable tier)
   - Mark hoursUntil: approximate hours from now

5. Write a CONCIERGE NOTE for each — be specific and personal:
   Bad: "This event matches your music taste"
   Good: "Since you love Deep House and prefer high-end venues, this rooftop set by a Berlin-based DJ is exactly the sound + setting your profile signals — and it's only 6 hours away"

Return ONLY valid JSON, top 3 CONFIRMED OPEN events after scoring and filtering:
{
  "events": [
    {
      "name": "Event name",
      "venueName": "Venue name",
      "date": "Sat 3 May",
      "time": "10pm",
      "price": "Free / ₪80 / etc",
      "matchScore": 94,
      "hoursUntil": 18,
      "tags": ["deep-house", "rooftop"],
      "conciergeNote": "Personal explanation referencing their specific profile",
      "ticketUrl": "url or empty string"
    }
  ]
}`;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 2000,
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [{ role: 'user', content: prompt }]
      })
    });

    const data = await response.json();

    // Extract the final text response (after tool use)
    const textBlock = data.content?.filter(b => b.type === 'text').map(b => b.text).join('');
    if (!textBlock) return res.status(500).json({ error: 'No response from AI' });

    // Extract JSON robustly — find the events array
    let result;
    try {
      // Try direct parse first (clean response)
      const cleaned = textBlock.replace(/```json|```/g, '').trim();
      result = JSON.parse(cleaned);
    } catch {
      // Find JSON object between first { and last }
      const start = textBlock.indexOf('{');
      const end = textBlock.lastIndexOf('}');
      if (start === -1 || end === -1) {
        return res.status(500).json({ error: 'No events found for your location. Try again.' });
      }
      result = JSON.parse(textBlock.slice(start, end + 1));
    }

    // Apply timing boost on backend as safety
    if (result.events) {
      result.events = result.events.map(ev => {
        if (ev.hoursUntil !== undefined && ev.hoursUntil <= 48) {
          ev.matchScore = Math.min(100, Math.round(ev.matchScore * 1.5));
        }
        return ev;
      }).sort((a,b) => b.matchScore - a.matchScore).slice(0,3);
    }

    res.json(result);

  } catch (err) {
    console.error('Event discover error:', err);
    res.status(500).json({ error: 'Failed to discover events. Try again.' });
  }
});


/* ─────────────────────────────────────────
   GET /api/ai/photos
───────────────────────────────────────── */
router.get('/photos', auth, async (req, res) => {
  try {
    const User = require('../models/User');
    const user = await User.findById(req.userId).select('aiPhotos');
    res.json({ photos: user?.aiPhotos || [] });
  } catch { res.status(500).json({ error: 'Server error' }); }
});

/* ─────────────────────────────────────────
   DELETE /api/ai/photo/:publicId
───────────────────────────────────────── */
router.delete('/photo/:publicId', auth, async (req, res) => {
  try {
    const User = require('../models/User');
    const cloudinary = require('cloudinary').v2;
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ error: 'Not found' });
    const publicId = decodeURIComponent(req.params.publicId);
    try { await cloudinary.uploader.destroy(publicId); } catch {}
    user.aiPhotos = (user.aiPhotos || []).filter(p => p.publicId !== publicId);
    await user.save();
    res.json({ ok: true });
  } catch { res.status(500).json({ error: 'Server error' }); }
});
/* ─────────────────────────────────────────
   POST /api/ai/preferences
   Save music + event preferences without re-analyzing photos
───────────────────────────────────────── */
router.post('/preferences', auth, async (req, res) => {
  try {
    const { music, goal, atmosphere, soundVibe, crowdSize, tags } = req.body;
    const User = require('../models/User');
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (music?.length)    user.aiProfile.musicGenres = music;
    if (goal)             user.aiProfile.eventGoal   = goal;
    if (atmosphere)       user.aiProfile.atmosphere  = atmosphere;
    if (soundVibe)        user.aiProfile.soundVibe   = soundVibe;
    if (crowdSize)        user.aiProfile.crowdSize   = crowdSize;
    if (req.body.replace) { // V2 profile editor sends the full state, so empty values clear
      if (Array.isArray(music)) user.aiProfile.musicGenres = music;
      ['eventGoal:goal','atmosphere:atmosphere','soundVibe:soundVibe','crowdSize:crowdSize'].forEach(m => {
        const [field, key] = m.split(':'); if (typeof req.body[key] === 'string') user.aiProfile[field] = req.body[key];
      });
    }
    if (Array.isArray(tags)) user.aiProfile.tags = tags.map(t => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 30);

    user.markModified('aiProfile');
    await user.save();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/* ─────────────────────────────────────────
   POST /api/ai/photo-scan  (V2 "From a photo")
   V1 AI scan (image + location → names) + verification:
   each name must be a real, open Google place within 1 km of the photo.
   Returns { places: [verified], ideas: [names that didn't verify] }
───────────────────────────────────────── */
router.post('/photo-scan', auth, async (req, res) => {
  try {
    const { imageBase64, mimeType, lat, lng, nearby = [] } = req.body;
    if (!imageBase64) return res.status(400).json({ error: 'No photo' });
    const hasGps = lat != null && lng != null;
    const geminiKey = process.env.GEMINI_API_KEY, mapsKey = process.env.GOOGLE_MAPS_API_KEY;
    if (!geminiKey) return res.status(500).json({ error: 'AI not configured' });

    let address = hasGps ? `${lat},${lng}` : '', city = '';
    if (mapsKey && hasGps) {
      const g = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${mapsKey}`).then(r => r.json()).catch(() => ({}));
      const r0 = g.results?.[0];
      if (r0) {
        address = r0.formatted_address;
        city = (r0.address_components || []).find(c => c.types.includes('locality'))?.long_name || '';
      }
    }
    const near = (Array.isArray(nearby) ? nearby : []).slice(0, 15).map(String);
    const prompt = `You are helping a user save a place in a travel app from a photo they took.

${hasGps ? `GPS location: ${address}.` : 'The photo has NO location data — identify the place and its city from the photo alone.'}
It may be a normal photo OR a screenshot (Instagram, TikTok, Google Maps, a website). READ ALL TEXT in the image in any language (Hebrew, Greek, etc.): account handles (e.g. "kamado.ramen.il" → "Kamado Ramen"), captions, overlaid text, location pins (📍), street addresses, menus, signs.
${near.length ? `Google places within a few hundred metres: ${near.join(' | ')}.\n` : ''}Also look at logos or branding, type of establishment (cafe, restaurant, bar, club, viewpoint, beach, hotel, museum, market, street, park, etc.), architecture and vibe.

Combine what you SEE${hasGps ? ' with the location' : ''} to suggest 3 place names.
Rules:
- If you can read the place's name (sign, brand, account handle, caption), the first name MUST be that name, written the way it would appear on Google Maps.
- If the photo clearly matches one of the nearby Google places, use its exact name.
- Otherwise give short, specific names (2-5 words), not generic like "Nice Place".
${hasGps ? '- Respond ONLY with a JSON array of exactly 3 strings. No markdown.' : '- Respond ONLY with a JSON array of exactly 3 objects: [{"name":"...","city":"City, Country","address":"street address if written in the image, else empty"}]. Use the city you think it is in (e.g. an address "המייסדים 27, כרכור" → city "Karkur, Israel"); if you cannot tell, use "". No markdown.'}`;

    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ inline_data: { mime_type: mimeType || 'image/jpeg', data: imageBase64 } }, { text: prompt }] }],
        generationConfig: { maxOutputTokens: 4000, temperature: 0.2, responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 1024 } }
      })
    });
    const data = await r.json();
    let raw = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
    if (!raw) console.log('[photo-scan] empty AI reply', JSON.stringify(data).slice(0, 300));
    let viaClaude = '';
    if (!raw && process.env.ANTHROPIC_API_KEY) { // Gemini down / out of credit → Claude reads the photo instead
      try {
        const cr = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 1200,
            messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: mimeType || 'image/jpeg', data: imageBase64 } }, { type: 'text', text: prompt + '\nReply with the JSON array only.' }] }] })
        });
        const cd = await cr.json();
        raw = (cd.content || []).map(c => c.text || '').join('');
        viaClaude = cr.ok ? ' → Claude read it instead' : ` → Claude HTTP ${cr.status} ${String(cd.error && cd.error.message || '').slice(0, 80)}`;
        console.log('[photo-scan] Claude fallback', cr.status, raw.slice(0, 200));
      } catch (e) { viaClaude = ' → Claude error ' + e.message; }
    }
    const dbg = [`AI HTTP ${r.status}${data.error ? ' ' + String(data.error.message || '').slice(0, 120) : ''}${!raw && !data.error ? ' empty (' + (data.candidates?.[0]?.finishReason || data.promptFeedback?.blockReason || '?') + ')' : ''}${viaClaude}`];
    let names = [];
    try { names = JSON.parse(raw); } catch { try { names = JSON.parse((raw.match(/\[[\s\S]*\]/) || ['[]'])[0]); } catch {} }
    if (!Array.isArray(names) && Array.isArray(names?.places)) names = names.places;
    if (!Array.isArray(names) || !names.length) {
      // broken JSON (e.g. Hebrew ת"א quotes) → pull the names out by hand
      names = [...raw.matchAll(/"name"\s*:\s*"([^"]+)"(?:[^}]*?"city"\s*:\s*"([^"]*)")?/g)].map(m => ({ name: m[1], city: m[2] || '' }));
      if (!names.length) console.log('[photo-scan] could not parse AI reply:', raw.slice(0, 400));
    }
    names = (Array.isArray(names) ? names : []).map(n => typeof n === 'string' ? { name: n } : { name: n?.name, city: n?.city || '', address: n?.address || '' }).filter(n => n.name && String(n.name).trim()).slice(0, 3);
    console.log('[photo-scan]', address || 'no GPS', '→ AI:', JSON.stringify(names));

    const vp = require('../services/verifyPlace');
    const closed = await vp.closedList(city || names[0]?.city || '');
    const checks = await Promise.all(names.map(n => vp.verifyNear(hasGps ? { name: n.name, lat, lng, closed } : { name: n.name, city: n.city, address: n.address, closed }).catch(e => ({ ok: false, reason: e.message }))));
    const places = [], ideas = [];
    dbg.push(names.length ? 'AI read: ' + names.map(n => n.name + (n.city ? ' (' + n.city + ')' : '')).join(', ') : 'AI read no place name');
    checks.forEach((v, i) => {
      console.log('[photo-scan]', names[i].name, v.ok ? `✅ ${v.place.name} (${v.place.distM}m)` : `❌ ${v.reason}`);
      if (!v.ok) dbg.push(`${names[i].name}: ${v.reason}`);
      if (v.ok) { if (!places.some(p => p.placeId === v.place.placeId)) places.push(v.place); }
      else if (!/closed/i.test(v.reason)) ideas.push(hasGps ? names[i].name : { name: names[i].name, city: names[i].city || '', address: names[i].address || '' });
    });
    res.json({ places, ideas, address, debug: dbg.join(' · ') });
  } catch (err) {
    console.error('[photo-scan] ❌', err.message);
    res.status(500).json({ error: 'AI scan failed', places: [], ideas: [], debug: 'error: ' + err.message });
  }
});

/* ─────────────────────────────────────────
   POST /api/ai/place-name-suggestions
   Accepts a base64 image + address,
   returns 3 AI-suggested place names
───────────────────────────────────────── */
router.post('/place-name-suggestions', auth, async (req, res) => {
  console.log('[place-name-suggestions] ▶ Request received');
  try {
    const { imageBase64, mimeType, address } = req.body;
    console.log('[place-name-suggestions] address:', address);
    console.log('[place-name-suggestions] mimeType:', mimeType);
    console.log('[place-name-suggestions] imageBase64 length:', imageBase64?.length || 0);

    if (!imageBase64) {
      console.warn('[place-name-suggestions] ❌ No image provided');
      return res.status(400).json({ error: 'No image provided' });
    }

    const geminiKey = process.env.GEMINI_API_KEY;
    console.log('[place-name-suggestions] GEMINI_API_KEY present:', !!geminiKey);
    if (!geminiKey) {
      console.error('[place-name-suggestions] ❌ No GEMINI_API_KEY in env');
      return res.status(500).json({ error: 'AI not configured' });
    }

    const prompt = `You are helping a user name a saved place in a travel app.\n\nGPS location: ${address || 'unknown'}.\nAnalyze the image carefully — look for: visible signs or branding, type of establishment (cafe, restaurant, bar, viewpoint, beach, hotel, museum, market, street, park, etc.), architectural style, and overall vibe.\n\nCombine what you SEE in the image with the GPS location to suggest 3 short, specific place names the user could save this as.\n\nRules:\n- Each name should be 2-5 words max\n- Be specific (not generic like "Nice Place")\n- If you see a sign or brand name, use it\n- Respond ONLY with a valid JSON array of exactly 3 strings\n- No markdown, no explanation, just the array\n\nExample: ["KITA Business Library","Gangnam Study Cafe","Seoul Library View"]`;

    console.log('[place-name-suggestions] Calling Gemini vision API…');
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { inline_data: { mime_type: mimeType || 'image/jpeg', data: imageBase64 } },
              { text: prompt }
            ]
          }],
          generationConfig: { maxOutputTokens: 500, temperature: 0.3 }
        })
      }
    );

    console.log('[place-name-suggestions] Gemini HTTP status:', response.status);
    const data = await response.json();
    console.log('[place-name-suggestions] Gemini response:', JSON.stringify(data).slice(0, 300));

    const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || '[]';
    console.log('[place-name-suggestions] Raw text from Gemini:', raw);

    let suggestions = [];
    try { suggestions = JSON.parse(raw.replace(/```json|```/g, '').trim()); } catch(parseErr) {
      console.error('[place-name-suggestions] JSON parse error:', parseErr.message, '— raw:', raw);
    }
    if (!Array.isArray(suggestions)) suggestions = [];

    console.log('[place-name-suggestions] ✅ Returning suggestions:', suggestions);
    res.json({ suggestions: suggestions.slice(0, 3) });

  } catch (err) {
    console.error('[place-name-suggestions] ❌ Exception:', err.message, err.stack);
    res.status(500).json({ error: 'AI suggestion failed', suggestions: [] });
  }
});

/* ─────────────────────────────────────────
   POST /api/ai/ask  (V2 chat)
   { question, lat?, lng? } → { reply, places:[{name, why, address, lat, lng, placeId}] }
───────────────────────────────────────── */
router.post('/ask', auth, async (req, res) => {
  try {
    const { question = '', lat, lng } = req.body;
    if (!question.trim()) return res.status(400).json({ error: 'Question required' });
    const User  = require('../models/User');
    const Place = require('../models/Place');
    const [user, saved] = await Promise.all([
      User.findById(req.userId).select('aiProfile feedbackLoop'),
      Place.find({ user: req.userId }, 'name location status').sort({ createdAt: -1 }).limit(40)
    ]);
    const vp = require('../services/verifyPlace');
    const closedAll = await vp.closedList('');
    const tags = user?.aiProfile?.tags?.join(', ') || 'unknown';
    const savedList = saved.map(p => `${p.name} (${p.status === 'been' ? 'visited' : 'want to go'})`).join('; ') || 'none yet';
    const where = (lat != null && lng != null) ? `User is near coordinates ${Number(lat).toFixed(3)}, ${Number(lng).toFixed(3)}.` : '';
    const prompt = `You are Wander, a friendly travel assistant. Answer the user's question briefly.
${where}
User taste tags: ${tags}
User's saved places: ${savedList}${buildFeedbackContext(user?.feedbackLoop)}
NEVER suggest these permanently closed places: ${closedAll.slice(0, 80).join(', ') || 'none'}

Question: ${question}

If the question asks for places, suggest up to 4 REAL, specific places that exist on Google Maps.
Reply ONLY with valid JSON, no markdown:
{"reply":"1-3 short sentences","places":[{"name":"exact place name","city":"city, country","why":"max 8 words"}]}`;
    const result = extractJSON(await callGemini(prompt));
    if (!result) return res.status(500).json({ error: 'AI could not answer. Try again.' });
    const places = (await Promise.all((result.places || []).slice(0, 5).map(async p => {
      const v = await vp.verifyPlace({ name: p.name, city: p.city || '', why: p.why, closed: closedAll });
      if (!v.ok) { console.log(`[ai/ask] dropped "${p.name}": ${v.reason}`); return null; }
      return { ...v.place, why: p.why || '' };
    }))).filter(Boolean);
    res.json({ reply: result.reply || '', places });
  } catch (err) {
    console.error('[ai/ask]', err);
    res.status(500).json({ error: 'AI failed' });
  }
});

/* ─────────────────────────────────────────
   POST /api/ai/build-trip  (V2 "Build a trip")
   { city, startDate, endDate, wishes } → day-by-day plan + holidays/events
───────────────────────────────────────── */

router.post('/build-trip', auth, async (req, res) => {
  try {
    const { city = '', startDate = '', endDate = '', wishes = '' } = req.body;
    // Pace: how full each day is (relaxed 2-3 stops, balanced 4, packed 6)
    const PACE = { relaxed: { n: 3, txt: '2 or 3 stops per day, relaxed with free time' }, balanced: { n: 4, txt: '4 or 5 stops per day' }, packed: { n: 6, txt: '6 or 7 stops per day, a full and busy schedule' } };
    const pace = PACE[req.body.pace] || PACE.balanced;
    if (!city.trim() || !startDate) return res.status(400).json({ error: 'City and start date are required' });
    const start = new Date(startDate), end = new Date(endDate || startDate);
    if (isNaN(start) || isNaN(end) || end < start) return res.status(400).json({ error: 'Check the dates' });
    const nDays = Math.min(14, Math.round((end - start) / 86400000) + 1);
    const dates = Array.from({ length: nDays }, (_, i) => new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10));

    const User = require('../models/User');
    const user = await User.findById(req.userId).select('aiProfile feedbackLoop');
    const p = user?.aiProfile || {};
    const taste = [...(p.tags || []), ...(p.musicGenres || [])].slice(0, 15).join(', ') || 'unknown';

    const vc = require('../services/venueCapacity');
    let [closedNames, clubEvents, goOutEvents] = await Promise.all([
      require('../services/verifyPlace').closedList(city),
      vc.cityEvents(city, dates[0], dates[dates.length - 1]).catch(() => []),
      require('../services/eventer').cityEvents(city, dates[0], dates[dates.length - 1]).catch(() => [])
    ]);
    // Go-Out events fetched by the user's phone (Go-Out filters by the visitor's country)
    const phoneEvents = (Array.isArray(req.body.extraEvents) ? req.body.extraEvents : []).slice(0, 30)
      .filter(e => e && e.title && /^\d{4}-\d{2}-\d{2}$/.test(e.date) && e.date >= dates[0] && e.date <= dates[dates.length - 1])
      .map(e => ({ title: String(e.title).slice(0, 140), date: e.date, startTime: String(e.startTime || e.date).slice(0, 25), venue: String(e.venue || '').slice(0, 80),
        artists: [], url: /^https:\/\/www\.go-out\.co\/event\/\w+$/.test(e.url || '') ? e.url : '', source: 'goout' }));
    console.log(`[ai/build-trip] events: club listing ${clubEvents.length}, eventer ${goOutEvents.length}, go-out (phone) ${phoneEvents.length}`);
    // Israel: Eventer + Go-Out have far better coverage; merge with the club listing, no duplicate titles
    clubEvents = require('../services/eventDedupe').mergeEvents(goOutEvents, phoneEvents, clubEvents)
      .sort((a, b) => String(a.startTime || a.date).localeCompare(String(b.startTime || b.date)));
    const weatherP = require('../services/weather').tripWeather(city, dates).catch(() => null);
    // Trip mix: share of sights / food / coffee / nightlife / shopping (percent, sums to ~100)
    const MIXK = ['sights', 'food', 'coffee', 'night', 'shop'];
    const rawMix = req.body.mix && typeof req.body.mix === 'object' ? req.body.mix : null;
    const mix = rawMix ? Object.fromEntries(MIXK.map(k => [k, Math.max(0, Math.min(100, Number(rawMix[k]) || 0))])) : null;
    const baseN = pace.n;
    const mixCounts = nd => { // stops per category for nd days
      const total = nd * baseN, o = {};
      MIXK.forEach(k => { o[k] = Math.round(total * mix[k] / 100); });
      o.night = Math.min(o.night, nd); if (mix.night && !o.night) o.night = 1;
      return o;
    };
    // Real lists for the trip — every source the app has:
    // restaurants = MICHELIN + 50 Best Discovery + Boa Cama Boa Mesa + TheFork top + Google top rated, merged and scored (like Smart AI)
    // cafés = specialty coffee guide; plus the country's must-try food, and the traveler's saved "Where I'm staying"
    let michelin = [], cafes = [], restaurants = [], special = null, stay = null;
    const gkey = process.env.GOOGLE_MAPS_API_KEY;
    const center = await require('../services/verifyPlace').cityCenter(city, gkey).catch(() => null);
    const countryP = (async () => {
      if (city.includes(',')) return city.split(',').pop().trim();
      if (!center) return '';
      const o = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=3&accept-language=en&lat=${center.lat}&lon=${center.lng}`, { headers: { 'User-Agent': 'wander1' }, signal: AbortSignal.timeout(5000) }).then(r => r.json()).catch(() => ({}));
      return (o.address && o.address.country) || '';
    })();
    if (center) {
      const Place = require('../models/Place');
      const stays = await Place.find({ user: req.userId, source: 'stay' }, 'name location lat lng').lean().catch(() => []);
      stay = stays.map(s => ({ ...s, d: require('../services/restaurantSources').km(center, s) })).filter(s => s.d < 30).sort((a, b) => a.d - b.d)[0] || null;
    }
    {
      const rs = require('../services/restaurantSources'), wantFood = !mix || mix.food, townName = city.split(',')[0].trim();
      let bc = [], gf = [], ff = [], tf = [];
      [michelin, cafes, bc, gf, ff, tf, special] = await Promise.all([
        wantFood && center ? require('../services/michelin').around(center.lat, center.lng, 12000).catch(e => { console.log('[ai/build-trip] michelin', e.message); return []; }) : [],
        !mix || mix.coffee ? require('../services/coffeeTrip').cityGuide(townName).then(g => g.found ? g.cafes || [] : []).catch(() => []) : [],
        wantFood && center ? rs.bcbmAround(center.lat, center.lng, 12, gkey).catch(() => []) : [],
        wantFood && center ? rs.googleFavourites(center.lat, center.lng, 4000, gkey).catch(() => []) : [],
        wantFood ? require('../services/fifty').town(townName, gkey).catch(() => []) : [],
        wantFood && center ? rs.theforkAround(center.lat, center.lng, 12).catch(() => []) : [],
        countryP.then(c => c ? getSpecial(c).catch(() => null) : null)
      ]);
      michelin = michelin.slice().sort((a, b) => b.rank - a.rank).slice(0, 40);
      cafes = cafes.slice().sort((a, b) => (Number(b.winner) || 0) - (Number(a.winner) || 0) || (b.rating || 0) - (a.rating || 0)).slice(0, 25);
      // merge into one list: name → sources + score (same 0–100 scale as Smart AI)
      const nm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
      const all = [];
      const put = (name, lat, lng, src, score, extra) => {
        if (!name) return;
        const n = nm(name), hit = all.find(r => (nm(r.name).slice(0, 7) === n.slice(0, 7)) && (lat == null || r.lat == null || rs.km(r, { lat, lng }) < 0.15));
        if (hit) { if (!hit.src.includes(src)) { hit.src.push(src); hit.scores.push(score); } Object.assign(hit, extra || {}); }
        else all.push({ name, lat, lng, src: [src], scores: [score], ...(extra || {}) });
      };
      const MS = { 3: 100, 2: 95, 1: 90, 0.5: 85, 0: 80 };
      michelin.forEach(r => put(r.name, r.lat, r.lng, 'MICHELIN', MS[r.rank] || 80, { award: r.award, price: r.price }));
      ff.filter(x => x.type === 'restaurant' && !x.closed).forEach(x => put(x.name, x.lat, x.lng, '50 Best', 85));
      bc.forEach(x => put(x.name, x.lat, x.lng, 'Boa Cama Boa Mesa', 82));
      gf.forEach(x => put(x.name, x.lat, x.lng, 'Google top rated', Math.max(0, Math.min(100, ((x.rating || 4.5) - 3.5) / 1.5 * 100))));
      tf.filter(t => t.topRank || (t.rating >= 9.2 && t.reviews >= 200)).forEach(t => put(t.name, t.lat, t.lng, 'TheFork top', Math.max(0, Math.min(100, (t.rating - 7) / 3 * 100)), { tfRank: t.topRank }));
      all.forEach(r => { r.score = Math.round(Math.min(100, r.scores.reduce((a, b) => a + b, 0) / r.scores.length + 2 * (r.src.length - 1))); });
      restaurants = all.sort((a, b) => b.src.length - a.src.length || b.score - a.score).slice(0, 45);
      console.log(`[ai/build-trip] mix ${JSON.stringify(mix)} · restaurants ${restaurants.length} (michelin ${michelin.length}, 50best ${ff.length}, bcbm ${bc.length}, google ${gf.length}, thefork top ${tf.filter(t => t.topRank).length}) · cafés ${cafes.length} · must-try ${special ? special.mustTry.length : 0} · stay ${stay ? stay.name : 'none'}`);
    }
    const mixRules = bd => {
      if (!mix) return '';
      const c = mixCounts(bd.length), lines = [];
      lines.push(`- TRIP MIX (the traveler chose this — follow it closely). For these ${bd.length} day(s) plan about: ${c.sights} sights/culture, ${c.food} restaurants, ${c.coffee} specialty cafés, ${c.night} nightlife stops, ${c.shop} shopping stops. A category with 0 must NOT appear at all.`);
      lines.push('- Give every stop a "type": one of "sights", "food", "coffee", "night", "shop".');
      lines.push('- Never write the word "Michelin" or name any guide in the title, summary or "why" texts.');
      if (c.food) lines.push('- Restaurants at lunch (12:30–14:00) or dinner (19:30–21:00).');
      if (c.coffee) lines.push('- Cafés in the morning or mid-afternoon.');
      if (c.night) lines.push('- Nightlife stops start at 22:00 or later, at most one per night. After a night out, start the next day at 11:00 or later.');
      if (c.shop) lines.push('- Shopping: markets ONLY on the weekdays they are open; also malls and shopping streets.');
      return lines.join('\n') + '\n';
    };
    const listRules = () => {
      const L = [];
      if (restaurants.length && (!mix || mix.food)) L.push('- RESTAURANTS: choose them from this list of recommended places (best first; "sources" = how many guides/ratings recommend it). Prefer places with 2+ sources, mix price levels, and keep them near that day\'s other stops:\n' + restaurants.map(r => `  ${r.name} (${r.src.length} source${r.src.length > 1 ? 's' : ''}, score ${r.score}${r.price ? ', ' + r.price : ''})`).join('\n'));
      if (cafes.length && (!mix || mix.coffee)) L.push('- CAFÉS: choose them from this specialty coffee guide list:\n' + cafes.map(x => `  ${x.name}${x.winner ? ' (award winner)' : ''}`).join('\n'));
      if (special && special.mustTry && special.mustTry.length) L.push('- LOCAL FOOD: the traveler should taste these local specialities during the trip: ' + special.mustTry.map(x => x.name).join(', ') + '. When a restaurant or café stop is a good place for one, say it in its "why" (e.g. "best francesinha in town"). Spread them over the days.');
      if (stay) L.push(`- The traveler is staying at "${stay.name}"${stay.location ? ' (' + stay.location + ')' : ''}. Start each day near there and end evenings within easy reach of it.`);
      return L.length ? L.join('\n') + '\n' : '';
    };
    if (mix) pace.n = pace.n + (mix.night ? 1 : 0); // a night out comes on top of the day's stops
    // Long trips are planned in blocks of up to 4 days (one AI answer per block, run in parallel) so the JSON never gets cut off
    const blocks = [];
    for (let i = 0; i < dates.length; i += 4) blocks.push(dates.slice(i, i + 4));
    const mkPrompt = (bd, bi) => `You are an expert local travel planner. Build a day-by-day trip.

City / destination: ${city}
${blocks.length > 1 ? `The whole trip is ${dates[0]} to ${dates[dates.length - 1]} (${nDays} days). Plan ONLY part ${bi + 1} of ${blocks.length}: ` : ''}Dates: ${bd[0]} to ${bd[bd.length - 1]} (${bd.length} day${bd.length > 1 ? 's' : ''})
${blocks.length > 1 ? `Other parts are planned separately — for variety, focus part ${bi + 1} on ${['the classic highlights and the old town', 'local neighbourhoods and food', 'hidden gems, markets and nature nearby', 'day-trip style spots and lesser-known areas'][bi % 4]}.\n` : ''}
What the traveler is looking for: ${wishes || 'a good mix of highlights, food and local spots'}
Traveler taste tags: ${taste}
${p.atmosphere ? 'Nightlife atmosphere preference: ' + p.atmosphere : ''}${buildFeedbackContext(user?.feedbackLoop)}

Rules:
- Use ONLY real, specific places that exist on Google Maps in or near ${city}.
- ${pace.txt} (some may be filtered out after verification), in a sensible geographic order, with a rough time (e.g. "09:30").
${mixRules(bd)}${listRules()}- Make sure each place is open on that weekday (e.g. many museums close on Mondays).
- Match the traveler's wishes above all.
- NEVER suggest these places, they are permanently closed: ${closedNames.join(', ') || 'none'}.
- Only suggest nightclubs you are sure are currently operating.
${bdEvents(bd).length ? '- REAL club events on these dates (from a live listing). If the traveler wants nightlife, use these for evening stops (stop name = the venue name, why = event title):\n' + bdEvents(bd).map(e => `  ${e.date}: "${e.title}" at ${e.venue}${e.artists.length ? ' with ' + e.artists.join(', ') : ''}`).join('\n') : ''}
${bi === 0 ? `- "title" is for the WHOLE trip (never mention parts or blocks).
- "holidays": ONLY real public holidays (national or religious) that fall within or right around these dates in that country, with their impact (closures, crowds). If there are none, return an empty array. Never add entries like "No holiday".
- "events": max 4 well-known festivals, exhibitions or seasonal happenings in ${city} at this time of year (NOT club nights or parties — those are handled separately). Only ones you are confident about. Cover the WHOLE trip ${dates[0]} to ${dates[dates.length - 1]} for holidays and events.` : '- Return "holidays": [] and "events": [] (handled elsewhere).'}

Reply ONLY with valid JSON, no markdown:
{
 "title": "short trip title",
 "summary": "2 sentences",
 "holidays": [{"date":"YYYY-MM-DD","name":"","note":"short impact for traveler"}],
 "events": [{"when":"dates or 'all month'","name":"","note":"short"}],
 "days": [{"date":"YYYY-MM-DD","title":"theme of the day","stops":[{"time":"09:30","name":"exact place name","why":"max 10 words"${mix ? ',"type":"sights"' : ''}}]}]
}`;
    const bdEvents = bd => clubEvents.filter(e => e.date >= bd[0] && e.date <= bd[bd.length - 1]);
    const runBlock = async (bd, bi) => {
      const prompt = mkPrompt(bd, bi);
      // Long multi-day plans need a big token budget (2000 default truncated the JSON)
      let raw = await callGemini(prompt, 8000);
      let part = extractJSON(raw);
      if (!part || !Array.isArray(part.days)) {
        console.log('[ai/build-trip] block', bi, 'parse failed, len', (raw || '').length, 'tail:', (raw || '').slice(-200));
        raw = await callGemini(prompt + `\n\nKeep it compact: max ${pace.n} stops per day, "why" max 6 words, max 4 holidays and 4 events. Output must be complete valid JSON.`, 8000);
        part = extractJSON(raw);
      }
      if (!part || !Array.isArray(part.days)) { console.log('[ai/build-trip] block', bi, 'failed twice'); return null; }
      part.days = bd.map((date, i) => ({ ...(part.days.find(d => d.date === date) || part.days[i] || { title: '', stops: [] }), date }));
      return part;
    };
    const parts = await Promise.all(blocks.map((bd, bi) => runBlock(bd, bi)));
    if (!parts[0] && parts.every(x => !x)) return res.status(500).json({ error: 'Could not build the trip. Try again.' });
    const head = parts.find(Boolean);
    const cleanTitle = t => String(t || '').replace(/\s*[\(\[]?\s*part\s*\d+(\s*(of|\/)\s*\d+)?\s*[\)\]]?\s*$/i, '').replace(/\s*[-–:]\s*$/, '').trim();
    const plan = { title: cleanTitle(head.title) || city, summary: head.summary, holidays: (parts[0] || {}).holidays || [], events: (parts[0] || {}).events || [],
      days: parts.flatMap((x, bi) => x ? x.days : blocks[bi].map(date => ({ date, title: '', stops: [] }))) };
    // Same place suggested in two blocks → keep the first
    const seenNames = new Set();
    plan.days.forEach(d => { d.stops = (d.stops || []).filter(st => { const k = String(st.name || '').toLowerCase().trim(); if (!k || seenNames.has(k)) return false; seenNames.add(k); return true; }); });
    console.log(`[ai/build-trip] ${city} ${nDays} days, pace ${req.body.pace || 'balanced'}, ${blocks.length} block(s)`);

    const key = process.env.GOOGLE_MAPS_API_KEY;
    const vp = require('../services/verifyPlace');
    const dropped = [];
    // Verify all stops, max 8 at a time (long trips have many stops)
    const jobs = plan.days.slice(0, nDays).flatMap((d, di) => (d.stops || []).slice(0, pace.n + 1).map(s => async () => {
      const v = await vp.verifyPlace({ name: s.name, city, why: s.why, date: dates[di], closed: closedNames }).catch(e => ({ ok: false, reason: e.message }));
      if (!v.ok) { dropped.push(`${s.name}: ${v.reason}`); return; }
      Object.assign(s, v.place);
    }));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(8, jobs.length) }, async () => { while (next < jobs.length) await jobs[next++](); }));
    if (dropped.length) console.log('[ai/build-trip] dropped stops:', dropped.join('; '));
    plan.days = plan.days.slice(0, nDays).map((d, i) => ({ ...d, date: dates[i], stops: (d.stops || []).filter(s => s.lat != null).slice(0, pace.n) }));
    // Badges from the real guides
    const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9\u00c0-\u024f]+/g, ' ').trim();
    plan.days.forEach(d => d.stops.forEach(st => {
      const n = norm(st.name);
      const m = michelin.find(r => { const rn = norm(r.name); return rn && (n === rn || n.startsWith(rn + ' ') || rn.startsWith(n + ' ')); });
      if (m && m.rank) st.badge = m.award;
      const rr = restaurants.find(r => { const rn = norm(r.name); return rn && (n === rn || n.startsWith(rn + ' ') || rn.startsWith(n + ' ')); });
      if (rr && !st.badge) st.badge = rr.src.length >= 2 ? '✨ Recommended by ' + rr.src.length + ' sources' : rr.src[0] === 'TheFork top' ? 'TheFork Top' + (rr.tfRank ? ' 100 #' + rr.tfRank : '') : rr.src[0] === 'Google top rated' ? '⭐ Top rated on Google' : rr.src[0];
      const c = !m && !rr && cafes.find(x => { const xn = norm(x.name); return xn && (n === xn || n.startsWith(xn + ' ') || xn.startsWith(n + ' ')); });
      if (c) st.badge = c.winner ? '🏆 Award-winning café' : '☕ Specialty coffee guide';
    }));
    plan.pace = req.body.pace || 'balanced';
    plan.mix = mix;
    plan.sources = { restaurants: restaurants.length, cafes: cafes.length, mustTry: special ? special.mustTry.map(x => x.name) : [], stay: stay ? stay.name : '' };
    plan.droppedCount = dropped.length;
    plan.clubEvents = clubEvents;
    plan.weather = await weatherP;
    if (!plan.weather) { // regions like "Sicily" aren't found by the weather service → use the first real stop's location
      const st = plan.days.flatMap(d => d.stops || []).find(x => x.lat != null);
      if (st) plan.weather = await require('../services/weather').tripWeather({ lat: st.lat, lng: st.lng }, dates).catch(() => null);
      console.log('[ai/build-trip] weather by stop location:', plan.weather ? plan.weather.summary : 'none');
    }
    plan.city = city; plan.startDate = dates[0]; plan.endDate = dates[dates.length - 1];
    res.json(plan);
  } catch (err) {
    console.error('[ai/build-trip]', err);
    res.status(500).json({ error: 'Could not build the trip' });
  }
});

/* POST /api/ai/verify  { items:[{name, city, why, night}] } → { results:[{ok, reason, place}] } */
router.post('/verify', auth, async (req, res) => {
  try {
    const vp = require('../services/verifyPlace');
    const items = (req.body.items || []).slice(0, 8);
    const closed = await vp.closedList(items[0]?.city || '');
    const results = await Promise.all(items.map(i => vp.verifyPlace({ ...i, closed }).catch(e => ({ ok: false, reason: e.message }))));
    results.forEach((r, i) => { if (!r.ok) console.log(`[ai/verify] dropped "${items[i].name}": ${r.reason}`); });
    res.json({ results });
  } catch (err) { console.error('[ai/verify]', err); res.status(500).json({ error: 'Verify failed' }); }
});

// Expose for routes/places.js (module.exports is the router)
router.updateFeedbackLoop = updateFeedbackLoop;

/* ─────────────────────────────────────────
   POST /api/ai/tonight  { city, date:'YYYY-MM-DD', extraEvents? }
   Real parties tonight (Eventer + club listing + Go-Out from the phone), ranked for the user
───────────────────────────────────────── */
router.post('/tonight', auth, async (req, res) => {
  try {
    const { city = '', date = '' } = req.body;
    if (!city || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'city and date required' });
    const next = new Date(new Date(date + 'T12:00:00Z').getTime() + 86400000).toISOString().slice(0, 10);
    const [eventer, listing] = await Promise.all([
      require('../services/eventer').cityEvents(city, date, next, 40).catch(() => []),
      require('../services/venueCapacity').cityEvents(city, date, next, 20).catch(() => [])
    ]);
    const phone = (Array.isArray(req.body.extraEvents) ? req.body.extraEvents : []).slice(0, 40)
      .filter(e => e && e.title && (e.date === date || e.date === next))
      .map(e => ({ title: String(e.title).slice(0, 140), date: e.date, startTime: String(e.startTime || e.date).slice(0, 25), venue: String(e.venue || '').slice(0, 80),
        artists: [], url: /^https:\/\/www\.go-out\.co\/event\/\w+$/.test(e.url || '') ? e.url : '', source: 'goout' }));
    // tonight = events on `date`, plus after-midnight starts (before 06:00) on the next day
    const hourOf = e => { const m = String(e.startTime || '').match(/T(\d{2}):/); return m ? +m[1] : 22; };
    const tonightOnly = l => l.filter(e => e.date === date || (e.date === next && hourOf(e) < 6));
    const events = require('../services/eventDedupe').mergeEvents(tonightOnly(eventer), tonightOnly(phone), tonightOnly(listing)).slice(0, 30);
    console.log(`[ai/tonight] ${city} ${date}: eventer ${eventer.length}, go-out ${phone.length}, listing ${listing.length} → ${events.length} tonight`);
    if (!events.length) return res.json({ events: [] });

    const User = require('../models/User');
    const p = (await User.findById(req.userId).select('aiProfile'))?.aiProfile || {};
    const prompt = `Rank tonight's parties for this person.
Taste: music ${(p.musicGenres || []).join(', ') || 'any'}; mission ${p.eventGoal || 'any'}; room ${p.atmosphere || 'any'}; sound ${p.soundVibe || 'any'}; crowd size ${p.crowdSize || 'any'}; tags ${(p.tags || []).slice(0, 10).join(', ')}
Parties:
${events.map((e, i) => `[${i}] ${e.title}${e.venue ? ' @ ' + e.venue : ''}${e.artists?.length ? ' with ' + e.artists.join(', ') : ''}`).join('\n')}
Reply ONLY with JSON: {"ranked":[{"i":0,"match":87,"why":"max 8 words"}]} — include every party, best first.`;
    let ranked = [];
    try { ranked = extractJSON(await callGemini(prompt, 2500))?.ranked || []; } catch {}
    const byI = new Map(ranked.map(r => [Number(r.i), r]));
    const out = events.map((e, i) => ({ ...e, match: Math.max(0, Math.min(100, Number(byI.get(i)?.match) || 0)), why: byI.get(i)?.why || '' }))
      .sort((a, b) => b.match - a.match || String(a.startTime).localeCompare(String(b.startTime)));
    res.json({ events: out.slice(0, 12) });
  } catch (err) {
    console.error('[ai/tonight]', err);
    res.status(500).json({ error: 'Could not load tonight’s events' });
  }
});
