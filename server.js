require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');

// ── Error logging helper ──
async function logError(err, req = null, statusCode = 500, level = 'error') {
  try {
    const ErrorLog = require('./models/ErrorLog');
    
    // Sanitize body — remove sensitive fields
    let body = '';
    if (req && req.body) {
      const sanitized = { ...req.body };
      ['password','token','imageBase64','base64'].forEach(k => {
        if (sanitized[k]) sanitized[k] = '[redacted]';
      });
      body = JSON.stringify(sanitized).slice(0, 500);
    }

    await ErrorLog.create({
      route: req ? req.originalUrl || req.path || '' : '',
      method: req ? req.method || '' : '',
      statusCode,
      message: err?.message || String(err),
      stack: err?.stack || '',
      userId: req?.userId || '',
      body,
      level
    });
  } catch (e) {
    console.error('Failed to log error:', e.message);
  }
}

global.logError = logError;

const app = express();

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
// V2 is the app: the old addresses go to V2 (old V1 kept at /V1 as a backup)
const toV2 = (req, res) => { const q = req.originalUrl.indexOf('?'); res.redirect(302, '/V2' + (req.path === '/' || req.path === '/index.html' ? '' : req.path) + (q >= 0 ? req.originalUrl.slice(q) : '')); };
app.get(['/', '/index.html', '/reset-password'], toV2);
app.get('/trip/:token', (req, res) => res.redirect(302, '/V2/trip/' + encodeURIComponent(req.params.token)));
app.get(['/V1', '/v1'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use(express.static(path.join(__dirname, 'public')));

// MongoDB
mongoose.connect(process.env.MONGODB_URI)
  .then(() => console.log('✅ MongoDB connected'))
  .catch(err => console.error('❌ MongoDB error:', err));

// Expose Maps API key to frontend (authenticated requests only)
// The key is never hard-coded in public HTML
app.get('/api/config/maps-key', (req, res) => { // public — needed for share page map preview
  res.json({ key: process.env.GOOGLE_MAPS_API_KEY });
});

// Expose Anthropic key to frontend (authenticated requests only)
app.get('/api/config/anthropic-key', require('./middleware/auth'), (req, res) => {
  res.json({ key: process.env.ANTHROPIC_API_KEY });
});

// Server-side image scan using Anthropic
app.post('/api/scan-image', require('./middleware/auth'), async (req, res) => {
  try {
    const { imageBase64, mediaType } = req.body;
    if (!imageBase64) return res.status(400).json({ error: 'No image provided' });

    const geminiKey = process.env.GEMINI_API_KEY;
    if (!geminiKey) return res.status(500).json({ error: 'Gemini API key not configured' });

    const prompt = `Look at this image carefully. Try to identify the place using TWO methods:
1. TEXT: Read any visible text, signs, address, location tags, or captions in the image.
2. VISUAL: If you recognize the place visually (famous landmark, restaurant, beach, etc.), identify it.

Reply ONLY with JSON in this exact format:
{"name":"Place Name","location":"City, Country","address":"full address if visible","method":"text"}
- method should be "text" if you found it from text/signs in the image
- method should be "visual" if you recognized it visually without text
- method should be "both" if both methods confirmed it
- If you cannot identify any place at all, reply: {"name":"","location":"","address":"","method":"none"}`;

    let text = null;
    const models = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
    for (const model of models) {
      try {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { inline_data: { mime_type: mediaType || 'image/jpeg', data: imageBase64 } },
                { text: prompt }
              ]
            }],
            generationConfig: { temperature: 0.1, maxOutputTokens: 1024 }
          })
        });
        const data = await response.json();
        if (data.error) { console.log('Gemini scan', model, 'failed:', data.error.message); continue; }
        text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (text) { console.log('✅ Gemini scan used:', model); break; }
      } catch(e) { console.log('Gemini scan error:', e.message); }
    }

    if (!text) return res.status(500).json({ error: 'Could not analyze image' });
    console.log('Gemini scan raw response:', text.slice(0, 600));

    // Robust JSON extraction — handle markdown fences, trailing text, unterminated strings
    let parsed = null;
    try {
      const cleaned = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
      parsed = JSON.parse(cleaned);
    } catch {
      // Try extracting JSON object between first { and last }
      const s = text.indexOf('{'), e = text.lastIndexOf('}');
      if (s >= 0 && e > s) {
        try { parsed = JSON.parse(text.slice(s, e + 1)); } catch {}
      }
    }
    if (!parsed) return res.status(200).json({ name: '', location: '', address: '', method: 'none' });

    // If we got a location, geocode it and fetch Google Places photo
    if (parsed.name || parsed.location || parsed.address) {
      const mapsKey = process.env.GOOGLE_MAPS_API_KEY;
      const searchQuery = parsed.address || parsed.name + ' ' + parsed.location;

      // 1. Geocode for lat/lng
      try {
        const geoRes = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(searchQuery)}&key=${mapsKey}`);
        const geoData = await geoRes.json();
        if (geoData.results && geoData.results[0]) {
          parsed.lat = geoData.results[0].geometry.location.lat;
          parsed.lng = geoData.results[0].geometry.location.lng;
          parsed.formattedAddress = geoData.results[0].formatted_address;
        }
      } catch(e) { console.log('Geocode failed:', e.message); }

      // 2. Search Google Places for photo
      try {
        const placesQuery = '"' + parsed.name + '" ' + (parsed.location || '');
        console.log(`AI Scan: Searching Places for photo: ${placesQuery}`);
        const placesRes = await fetch(`https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(placesQuery)}&key=${mapsKey}`);
        const placesData = await placesRes.json();
        console.log(`AI Scan: Places search status: ${placesData.status}, results: ${placesData.results?.length || 0}`);
        const place = placesData.results?.[0];
        if (place?.photos?.[0]?.photo_reference) {
          const photoRef = place.photos[0].photo_reference;
          parsed.googlePhotoUrl = `/api/proxy/google-photo?ref=${encodeURIComponent(photoRef)}`; // proxied through our server
          parsed.googlePlaceId = place.place_id;
          console.log(`AI Scan: ✅ Found Google Places photo for "${parsed.name}" (${place.name})`);
        } else {
          console.log(`AI Scan: No photo found for "${parsed.name}" — place: ${place?.name || 'not found'}`);
        }
      } catch(e) { console.log('Places photo fetch failed:', e.message); }
    }
    
    res.json(parsed);

  } catch (err) {
    console.error('Scan error:', err);
    res.status(500).json({ error: 'Scan failed' });
  }
});

// Public explore – no auth needed
app.get('/api/explore', async (req, res) => {
  try {
    const Place = require('./models/Place');
    const places = await Place.find({ $or: [{ isPublic: true }, { visibility: { $in: ['public','both'] } }] })
      .select('name location lat lng tags rating coverPhoto notes')
      .sort({ createdAt: -1 })
      .limit(500);
    res.json(places);
  } catch { res.status(500).json({ error: 'Server error' }); }
});
// Routes
app.use('/api/auth',   require('./routes/auth'));
app.use('/api/places', require('./routes/places'));
app.use('/api/trips',  require('./routes/trips'));
app.use('/api/share',  require('./routes/share'));
app.use('/api/upload', require('./routes/upload'));
app.use('/api/posts',    require('./routes/posts'));
app.use('/api/users',    require('./routes/users'));
app.use('/api/photos',   require('./routes/photos'));
app.use('/api/messages', require('./routes/messages'));
app.use('/api/ai',       require('./routes/ai'));
app.use('/api/admin',    require('./routes/admin'));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/admin/coffee-import', (req, res) => res.sendFile(path.join(__dirname, 'public', 'coffee-import.html')));

// Reset password page
app.get('/reset-password', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'reset-password.html'));
});

// Serve index-new.html directly (new design preview)
app.get('/index-new.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index-new.html'));
});

// ── Auto-fetch Google Places photo for a saved place ──
app.post('/api/places/:id/fetch-google-photo', require('./middleware/auth'), async (req, res) => {
  try {
    const Place = require('./models/Place');
    const cloudinary = require('cloudinary').v2;
    const { name, location } = req.body;
    const mapsKey = process.env.GOOGLE_MAPS_API_KEY;

    // Find the place and verify ownership
    const place = await Place.findOne({ _id: req.params.id, user: req.userId });
    if (!place) return res.status(404).json({ error: 'Place not found' });
    if (place.coverPhoto) return res.json({ coverPhoto: place.coverPhoto }); // already has one

    // Search Google Places
    const query = '"' + name + '" ' + (location || '');
    const placesRes = await fetch(`https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(query)}&key=${mapsKey}`);
    const placesData = await placesRes.json();
    const gPlace = placesData.results?.[0];
    const photoRef = gPlace?.photos?.[0]?.photo_reference;
    if (!photoRef) return res.json({ coverPhoto: null });

    // Fetch photo and upload to Cloudinary
    const photoRes = await fetch(`https://maps.googleapis.com/maps/api/place/photo?maxwidth=800&photo_reference=${photoRef}&key=${mapsKey}`);
    if (!photoRes.ok) return res.json({ coverPhoto: null });

    const buffer = Buffer.from(await photoRes.arrayBuffer());
    const uploadResult = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: 'wandr/covers', resource_type: 'image' },
        (err, result) => err ? reject(err) : resolve(result)
      );
      stream.end(buffer);
    });

    // Save to place
    place.coverPhoto = uploadResult.secure_url;
    await place.save();
    console.log(`Auto cover photo saved for "${name}": ${uploadResult.secure_url}`);
    res.json({ coverPhoto: uploadResult.secure_url });
  } catch(e) {
    console.error('Auto photo error:', e.message);
    res.json({ coverPhoto: null });
  }
});

// ── Google Places photo proxy (avoids CORS) ──
app.get('/api/proxy/google-photo', require('./middleware/auth'), async (req, res) => {
  try {
    const { ref } = req.query;
    if (!ref) return res.status(400).json({ error: 'No photo reference' });
    const mapsKey = process.env.GOOGLE_MAPS_API_KEY;
    const photoRes = await fetch(`https://maps.googleapis.com/maps/api/place/photo?maxwidth=800&photo_reference=${encodeURIComponent(ref)}&key=${mapsKey}`);
    if (!photoRes.ok) return res.status(500).json({ error: 'Photo fetch failed' });
    const buffer = await photoRes.arrayBuffer();
    const contentType = photoRes.headers.get('content-type') || 'image/jpeg';
    res.set('Content-Type', contentType);
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(Buffer.from(buffer));
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── User closure report (authenticated) ──
app.post('/api/report-closure', require('./middleware/auth'), async (req, res) => {
  try {
    const ClosureReport = require('./models/ClosureReport');
    const User = require('./models/User');
    const { venueName, city } = req.body;
    if (!venueName) return res.status(400).json({ error: 'venueName required' });

    // Avoid duplicate reports for same venue from same user
    const existing = await ClosureReport.findOne({ venueName, reportedBy: req.userId });
    if (existing) return res.json({ ok: true, message: 'Already reported' });

    const user = await User.findById(req.userId).select('handle');
    await ClosureReport.create({
      venueName,
      city: city || '',
      reportedBy: req.userId,
      reporterHandle: user?.handle || ''
    });

    // Also log to ErrorLog so it appears in admin error dashboard
    const ErrorLog = require('./models/ErrorLog');
    await ErrorLog.create({
      level: 'info',
      message: `User reported venue as permanently closed: "${venueName}"${city ? ' in ' + city : ''}`,
      route: '/api/report-closure',
      method: 'POST',
      userId: req.userId,
      body: JSON.stringify({ venueName, city, reportedBy: user?.handle || '' }),
      stack: `Reported by @${user?.handle || req.userId} at ${new Date().toISOString()}`
    });

    // Console log so it appears in Render logs too
    console.log(`🚫 CLOSURE REPORT: "${venueName}"${city ? ' in ' + city : ''} — reported by @${user?.handle || req.userId}`);

    res.json({ ok: true });
  } catch(err) {
    console.error('Closure report error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── Admin error log page (before SPA catch-all) ──
app.get('/admin/errors', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin-errors.html'));
});

// V2 (simple design) - same API and accounts
app.get(['/V2','/v2','/V2/*','/v2/*'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'v2.html'))); // /V2/trip/:token, /V2/reset-password

// SPA fallback - serves index.html for all non-API routes
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.redirect(302, '/V2');
});

// ── Global error handler ──
app.use(async (err, req, res, next) => {
  console.error('Unhandled error:', err.message);
  await logError(err, req, 500);
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Wandr running on http://localhost:${PORT}`));
