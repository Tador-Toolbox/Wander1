const mongoose = require('mongoose');

// European Coffee Trip city guide, resolved to Google places (cached per city)
const coffeeGuideSchema = new mongoose.Schema({
  city:      { type: String, required: true, unique: true }, // site slug, e.g. "athens"
  found:     { type: Boolean, default: true },               // false = no guide for this city
  cafes: [{
    name: String, slug: String, url: String, winner: String, rank: Number,
    placeId: String, address: String, lat: Number, lng: Number, rating: Number, reviews: Number,
    _id: false
  }],
  ver:       Number,
  source:    String,   // 'import' = loaded from the browser export (never expires; refreshed by a new import)
  resolved:  Boolean,  // import only: cafés already matched to Google
  country:   String,
  from:      String,   // where the list came from: import / page / web
  fetchedAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('CoffeeGuide', coffeeGuideSchema);
