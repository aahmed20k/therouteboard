// The geocoder can't be reached from every environment, so test the parsing
// and the failure paths against stubbed responses. The shape below is what the
// Census one-line endpoint actually returns.
const { geocodeOne } = require('../src/geocode');

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(46)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(46)} ${extra}`); fail++; };

const CENSUS_HIT = {
  result: {
    addressMatches: [{
      matchedAddress: '3333 BURNET AVE, CINCINNATI, OH, 45229',
      coordinates: { x: -84.50102, y: 39.14023 },
    }],
  },
};

function stub(impl) { global.fetch = impl; }

(async () => {
  // a normal match
  stub(async () => ({ ok: true, json: async () => CENSUS_HIT }));
  let r = await geocodeOne('3333 Burnet Ave', 'Cincinnati', 'OH', '45229');
  r && Math.abs(r.lat - 39.14023) < 1e-6 && Math.abs(r.lng + 84.50102) < 1e-6
    ? ok('parses lat from y and lng from x', `${r.lat}, ${r.lng}`)
    : bad('coordinate parse wrong', JSON.stringify(r));

  // no match
  stub(async () => ({ ok: true, json: async () => ({ result: { addressMatches: [] } }) }));
  r = await geocodeOne('999999 Nowhere Rd', 'Cincinnati', 'OH', '45229');
  r === null ? ok('returns null when nothing matches') : bad('should be null', JSON.stringify(r));

  // malformed body
  stub(async () => ({ ok: true, json: async () => ({}) }));
  r = await geocodeOne('3333 Burnet Ave', 'Cincinnati', 'OH', '45229');
  r === null ? ok('returns null on a malformed body') : bad('should be null', JSON.stringify(r));

  // non-numeric coordinates must not become NaN coordinates
  stub(async () => ({
    ok: true,
    json: async () => ({ result: { addressMatches: [{ coordinates: { x: 'abc', y: null } }] } }),
  }));
  r = await geocodeOne('3333 Burnet Ave', 'Cincinnati', 'OH', '45229');
  r === null ? ok('rejects non-numeric coordinates') : bad('NaN leaked through', JSON.stringify(r));

  // HTTP error
  stub(async () => ({ ok: false, status: 503, json: async () => ({}) }));
  try {
    await geocodeOne('3333 Burnet Ave', 'Cincinnati', 'OH', '45229');
    bad('should throw on HTTP 503');
  } catch (e) {
    /503/.test(e.message) ? ok('throws with the status on an HTTP error', e.message)
                          : bad('wrong error', e.message);
  }

  // network failure
  stub(async () => { throw new Error('fetch failed'); });
  try {
    await geocodeOne('3333 Burnet Ave', 'Cincinnati', 'OH', '45229');
    bad('should propagate a network failure');
  } catch (e) {
    ok('propagates a network failure to the caller', e.message);
  }

  // no address at all: never call the network
  let called = false;
  stub(async () => { called = true; return { ok: true, json: async () => CENSUS_HIT }; });
  r = await geocodeOne('', 'Cincinnati', 'OH', '45229');
  r === null && !called ? ok('skips the request when there is no street address')
                        : bad('called the geocoder with no address');

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})();
