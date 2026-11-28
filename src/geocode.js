// Street-level geocoding.
//
// Arrival detection is the reason this exists. A ZIP centroid can sit a mile or
// two from the actual building, so a 150 m geofence against one would never
// fire — the app would either never say "arrived" or say it in the wrong place.
//
// Uses the US Census Bureau geocoder: free, no API key, no signup, no rate
// limit worth worrying about, and it only covers US addresses, which is all
// this needs. If it can't place an address the site keeps its ZIP centroid and
// is marked as such, so the app knows not to trust it for arrival.
//
// Falls back gracefully: no network, no problem — nothing is overwritten.

const CENSUS_ONELINE =
  'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress';

const DEFAULT_TIMEOUT_MS = Number(process.env.GEOCODE_TIMEOUT_MS || 12000);
// Be a polite client of a free public service.
const DEFAULT_GAP_MS = Number(process.env.GEOCODE_GAP_MS || 250);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Geocode one address. Returns {lat, lng, matched} or null if not found.
 */
async function geocodeOne(addr, city, state, zip, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const oneline = [addr, city, state, zip].filter(Boolean).join(', ');
  if (!addr) return null;

  const url = new URL(CENSUS_ONELINE);
  url.searchParams.set('address', oneline);
  url.searchParams.set('benchmark', 'Public_AR_Current');
  url.searchParams.set('format', 'json');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`geocoder returned ${res.status}`);
    const body = await res.json();
    const matches = body && body.result && body.result.addressMatches;
    if (!Array.isArray(matches) || !matches.length) return null;
    const m = matches[0];
    const c = m.coordinates || {};
    const lat = Number(c.y), lng = Number(c.x);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return { lat, lng, matched: m.matchedAddress || oneline };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Geocode many sites, one at a time, reporting progress. Never throws for a
 * single failure — a site that can't be placed is reported and skipped.
 *
 * @param {Array<{id:number,addr:string,city:string,state:string,zip:string}>} sites
 * @param {(ev:object)=>void} onProgress
 */
async function geocodeSites(sites, onProgress = () => {}) {
  const out = { placed: [], missed: [], errors: [] };
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    try {
      const hit = await geocodeOne(s.addr, s.city, s.state, s.zip);
      if (hit) {
        out.placed.push({ ...s, ...hit });
        onProgress({ i: i + 1, n: sites.length, site: s, result: 'placed', hit });
      } else {
        out.missed.push(s);
        onProgress({ i: i + 1, n: sites.length, site: s, result: 'missed' });
      }
    } catch (e) {
      out.errors.push({ site: s, error: e.message });
      onProgress({ i: i + 1, n: sites.length, site: s, result: 'error', error: e.message });
    }
    if (i < sites.length - 1) await sleep(DEFAULT_GAP_MS);
  }
  return out;
}

/** Is this coordinate good enough to call an arrival from? */
function isPreciseGeo(geoSource) {
  return geoSource === 'geocoded' || geoSource === 'rep_confirmed' || geoSource === 'manual';
}

module.exports = { geocodeOne, geocodeSites, isPreciseGeo, CENSUS_ONELINE };
