// Putting the pharmacy on its own street.
//
// Out of the box the pharmacy's coordinates are the middle of its ZIP code,
// and every route is measured from them. These are the rules about when that
// gets corrected on its own and, more importantly, when it must not be
// touched: a position somebody typed in is theirs.

const basegeo = require('../src/basegeo');

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  if (got === want) { console.log(`ok    ${label.padEnd(52)} ${got}`); pass += 1; }
  else { console.log(`FAIL  ${label.padEnd(52)} got ${got} want ${want}`); fail += 1; }
};
const yes = (label, got) => eq(label, !!got, true);

// 45014's centre, straight out of data/zip-centroids.json.
const CENTRE = { lat: 39.3266, lng: -84.5479 };
// A street position a little way off the ZIP centre.
const STREET = { lat: 39.3330, lng: -84.5560 };

const PHARMACY = {
  name: 'Acme Field Services', addr: '100 Example Way',
  city: 'Fairfield', state: 'OH', zip: '45014',
};

/** A store that remembers what was written to it. */
function fakeStore(base) {
  const saved = [];
  return {
    saved,
    getSetting: async () => base,
    query: async (_sql, params) => { saved.push(JSON.parse(params[0])); },
  };
}
const quiet = { log: () => {} };

console.log('=== spotting a ZIP centroid ===');
{
  yes('the centre of the ZIP is one', basegeo.isZipCentroid({ ...PHARMACY, ...CENTRE }));
  eq('a street position is not', basegeo.isZipCentroid({ ...PHARMACY, ...STREET }), false);
  // Four decimal places in the file, so an exact match is not safe to require.
  yes('nor is a rounding difference a street position',
    basegeo.isZipCentroid({ ...PHARMACY, lat: 39.32661, lng: -84.54789 }));
  eq('no ZIP, no answer', basegeo.isZipCentroid({ ...CENTRE }), false);
  eq('a ZIP nobody has heard of', basegeo.isZipCentroid({ ...CENTRE, zip: '00000' }), false);
  eq('and nothing at all', basegeo.isZipCentroid(null), false);
}

(async () => {
  console.log('\n=== it fixes a position nobody ever set ===');
  {
    const store = fakeStore({ ...PHARMACY, ...CENTRE });
    const r = await basegeo.fix({
      store, log: quiet, lookup: async () => STREET,
    });
    yes('it moved', r.moved);
    eq('and saved once', store.saved.length, 1);
    eq('to the street position', store.saved[0].lat, STREET.lat);
    yes('reporting how far, in feet', r.feet > 2000 && r.feet < 6000);
    eq('keeping the address', store.saved[0].addr, PHARMACY.addr);
    eq('and the name', store.saved[0].name, PHARMACY.name);
  }

  console.log('\n=== and never touches one somebody set ===');
  {
    const store = fakeStore({ ...PHARMACY, ...STREET });
    const r = await basegeo.fix({
      store,
      log: quiet,
      lookup: async () => { throw new Error('must not be called'); },
    });
    eq('it leaves it alone', r.moved, false);
    eq('saying why', r.why, 'already placed');
    eq('and writes nothing', store.saved.length, 0);
  }

  console.log('\n=== when the lookup cannot help ===');
  {
    const offline = await basegeo.fix({
      store: fakeStore({ ...PHARMACY, ...CENTRE }),
      log: quiet,
      lookup: async () => { throw new Error('fetch failed'); },
    });
    eq('no network, no change', offline.moved, false);
    yes('and it says so', /unreachable/.test(offline.why));

    const unknown = await basegeo.fix({
      store: fakeStore({ ...PHARMACY, ...CENTRE }),
      log: quiet,
      lookup: async () => null,
    });
    eq('an address it does not know', unknown.moved, false);

    // A geocoder that answers with rubbish must not be allowed to move the
    // pharmacy into the Atlantic.
    const junk = await basegeo.fix({
      store: fakeStore({ ...PHARMACY, ...CENTRE }),
      log: quiet,
      lookup: async () => ({ lat: 'north', lng: null }),
    });
    eq('or answers with rubbish', junk.moved, false);
  }

  console.log('\n=== nothing set up yet ===');
  {
    const none = await basegeo.fix({ store: fakeStore(null), log: quiet });
    eq('no setting at all', none.moved, false);
    const noAddr = await basegeo.fix({
      store: fakeStore({ zip: '45014', ...CENTRE }), log: quiet,
    });
    eq('no address to look up', noAddr.moved, false);
    eq('saying why', noAddr.why, 'no pharmacy address set');
  }

  console.log('\n=== a database that is not there ===');
  {
    const r = await basegeo.fix({
      log: quiet,
      store: {
        getSetting: async () => { throw new Error('connection refused'); },
        query: async () => {},
      },
    });
    eq('is not a crash', r.moved, false);
    yes('just a reason', /could not read/.test(r.why));
  }

  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})();
