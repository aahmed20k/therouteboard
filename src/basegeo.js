// Putting the pharmacy where the pharmacy is.
//
// Every route is measured out from the pharmacy and back to it, so the whole
// day's order, mileage and drive time rest on one pair of numbers. And out of
// the box those numbers are the middle of the ZIP code, because that is all the
// importer has: a ZIP's centre can sit by a highway interchange, most of a mile
// from the actual front door. Every leg of every route is measured from the
// wrong end of the car park, and the error is largest for the stops closest to
// home, which are exactly the ones a rep squeezes in at the end of a day.
//
// There is a "Find it from the address" button on the pharmacy settings form,
// which has been the answer until now, and it is a bad answer: it only works
// if somebody knows the position is wrong, and nothing told them. So this runs
// at startup and fixes it without being asked.
//
// Narrow on purpose. It only acts when the stored coordinates are still the
// centre of the ZIP code — which is to say, nobody has ever set them — so a
// position somebody typed in or corrected is never touched. If the geocoder
// cannot be reached or does not know the address, nothing changes and the
// pharmacy keeps the position it had.

const geocode = require('./geocode');

// Required when it is needed, not when this file loads: src/db.js insists on
// DATABASE_URL the moment it is required, and the rules here are worth testing
// without a database behind them.
/* eslint-disable-next-line global-require */
const realStore = () => require('./db');

let CENTROIDS = {};
try {
  /* eslint-disable-next-line global-require */
  CENTROIDS = require('../data/zip-centroids.json');
} catch { CENTROIDS = {}; }

// Within about fifteen metres of the ZIP centroid is the centroid: the figure
// in the file has four decimal places, so an exact match is not safe to
// require.
const SAME = 0.0002;

/**
 * Is this position just the middle of its ZIP code?
 *
 * @param base the stored pharmacy setting
 */
function isZipCentroid(base) {
  const c = CENTROIDS[String((base && base.zip) || '').trim()];
  if (!c || !base) return false;
  return Math.abs(Number(base.lat) - c[0]) < SAME
    && Math.abs(Number(base.lng) - c[1]) < SAME;
}

/**
 * Geocode the pharmacy's own address, once, if nobody has ever placed it.
 *
 * Returns what it did, for the log and for the tests: { moved, feet } when it
 * improved the position, or { moved: false, why } when it left it alone.
 */
async function fix({ log = console, store = null, lookup = geocode.geocodeOne } = {}) {
  const shelf = store || realStore();
  let base;
  try {
    base = await shelf.getSetting('base', null);
  } catch (e) {
    return { moved: false, why: `could not read the setting: ${e.message}` };
  }
  if (!base || !base.addr) return { moved: false, why: 'no pharmacy address set' };
  if (!isZipCentroid(base)) return { moved: false, why: 'already placed' };

  let hit;
  try {
    hit = await lookup(base.addr, base.city, base.state, base.zip);
  } catch (e) {
    return { moved: false, why: `geocoder unreachable: ${e.message}` };
  }
  if (!hit || !Number.isFinite(hit.lat) || !Number.isFinite(hit.lng)) {
    return { moved: false, why: 'the geocoder does not know that address' };
  }

  // How far it moved, in feet, because that is the unit this error lives in.
  const R = 20902231; // earth radius in feet
  const tr = Math.PI / 180;
  const dLat = (hit.lat - base.lat) * tr;
  const dLng = (hit.lng - base.lng) * tr;
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(base.lat * tr) * Math.cos(hit.lat * tr) * Math.sin(dLng / 2) ** 2;
  const feet = Math.round(2 * R * Math.asin(Math.sqrt(s)));

  await shelf.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('base', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify({ ...base, lat: hit.lat, lng: hit.lng })]
  );
  log.log(`pharmacy position: moved ${feet} ft to the street address `
    + `(was the centre of ${base.zip}).`);
  return { moved: true, feet, lat: hit.lat, lng: hit.lng };
}

/** Fire and forget at startup; a failure here must never stop the server. */
function start() {
  fix().catch((e) => console.error('pharmacy position:', e.message));
}

module.exports = { fix, start, isZipCentroid };
