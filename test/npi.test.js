// Reading the NPI registry, without one.
//
// The lookup is injected, so everything that decides anything can be tested
// here with no network and no waiting. What it has to get right:
//
//   The practice location, not the mailing address. A registry record
//   carries both, and the mailing one is frequently a PO box or the billing
//   company — which is exactly the error we are hunting in our own data. The
//   obvious version takes the first address in the list and reports a
//   difference at nearly every practice.
//
//   A suite number is not a different building, and neither is "Road" vs
//   "Rd". The same street in a different ZIP is, because Ohio has several
//   of most street names.
//
//   A missing address, an NPI the registry has never heard of, and a lookup
//   that threw are three different answers, and only the last is worth
//   retrying.
//
//   node test/npi.test.js

const npi = require('../src/npi');

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(58)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(58)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

// A registry record shaped the way NPPES shapes them.
const record = ({ mailing, location, org = 'SAMPLE FAMILY MEDICINE' }) => ({
  results: [{
    basic: { organization_name: org },
    addresses: [
      ...(mailing ? [{ address_purpose: 'MAILING', ...mailing }] : []),
      ...(location ? [{ address_purpose: 'LOCATION', ...location }] : []),
    ],
  }],
});

console.log('--- which address the registry means ---');
{
  const body = record({
    mailing: { address_1: 'PO BOX 740023', city: 'CINCINNATI', state: 'OH', postal_code: '452740023' },
    location: { address_1: '100 Example Ln', city: 'Monroe', state: 'OH', postal_code: '450691234' },
  });
  const at = npi.practiceAddress(body.results[0]);
  eqq('the practice location is the one taken', at.addr, '100 Example Ln');
  eqq('the ZIP is the first five', at.zip, '45069');
  yes('the PO box is not what came back', !/PO BOX/i.test(at.addr));
}
{
  const body = record({ mailing: { address_1: 'PO BOX 1', city: 'X', state: 'OH', postal_code: '45069' } });
  yes('a record with no practice location has none',
    npi.practiceAddress(body.results[0]) === null);
}
{
  const at = npi.practiceAddress({
    addresses: [{
      address_purpose: 'LOCATION', address_1: '4600 Smith Rd', address_2: 'Ste 200',
      city: 'Cincinnati', state: 'OH', postal_code: '45212',
    }],
  });
  eqq('a second address line is joined on', at.addr, '4600 Smith Rd Ste 200');
}

console.log('\n--- what counts as the same front door ---');
{
  const same = [
    ['4600 Smith Road', '4600 Smith Rd'],
    ['4600 Smith Rd Ste 200', '4600 Smith Rd'],
    ['4600 SMITH RD.', '4600 smith rd'],
    ['123 North Main Street', '123 N Main St'],
  ];
  for (const [ours, theirs] of same) {
    eqq(`"${ours}" is "${theirs}"`,
      npi.compare({ addr: ours, zip: '45212' }, { addr: theirs, zip: '45212' }), 'match');
  }
}
{
  eqq('a different street differs',
    npi.compare({ addr: '4600 Smith Rd', zip: '45212' },
      { addr: '10500 Montgomery Rd', zip: '45242' }), 'differs');
  // Ohio has a Main Street in every town. The same street name in a
  // different ZIP is two different streets, not a match.
  eqq('the same street in another ZIP differs',
    npi.compare({ addr: '123 Main St', zip: '45069' },
      { addr: '123 Main St', zip: '45242' }), 'differs');
  eqq('a ZIP missing on one side does not create a difference',
    npi.compare({ addr: '123 Main St', zip: '' },
      { addr: '123 Main St', zip: '45242' }), 'match');
}
{
  eqq('no address from the registry is "missing"',
    npi.compare({ addr: '4600 Smith Rd', zip: '45212' }, null), 'missing');
  eqq('no address of our own is "missing" too',
    npi.compare({ addr: '', zip: '45212' }, { addr: '4600 Smith Rd', zip: '45212' }), 'missing');
}

console.log('\n--- reading a whole answer ---');
{
  const read = npi.readLookup(record({
    location: { address_1: '100 Example Ln', city: 'Monroe', state: 'OH', postal_code: '45069' },
  }), { addr: '100 Example Lane', zip: '45069' });
  eqq('an agreeing registry is a match', read.verdict, 'match');
  eqq('and it kept the name', read.reg_name, 'SAMPLE FAMILY MEDICINE');
}
{
  const read = npi.readLookup({ results: [] }, { addr: '100 Example Ln', zip: '45069' });
  eqq('an NPI the registry never heard of is "unknown"', read.verdict, 'unknown');
  yes('and it stored no address', read.reg_addr === null);
}
{
  const read = npi.readLookup({
    results: [{ basic: { first_name: 'Dana', last_name: 'Ruiz' }, addresses: [] }],
  }, { addr: '100 Example Ln', zip: '45069' });
  eqq('a record with no location is "missing"', read.verdict, 'missing');
  eqq('a person is named as a person', read.reg_name, 'Dana Ruiz');
}

console.log('\n--- the run ---');
(async () => {
  // A store that remembers what it was asked, so the run can be checked
  // without a database.
  const rows = [
    { npi: '1', site_id: 10, addr: '100 Example Ln', zip: '45069', name: 'A' },
    { npi: '2', site_id: 11, addr: '4600 Smith Rd', zip: '45212', name: 'B' },
    { npi: '3', site_id: 12, addr: '1 Nowhere St', zip: '45000', name: 'C' },
  ];
  const written = [];
  const store = {
    many: async () => rows,
    query: async (sql, vals) => { written.push(vals); return { rowCount: 1 }; },
  };
  const asked = [];
  const lookup = async (n) => {
    asked.push(n);
    if (n === '1') {
      return record({ location: { address_1: '100 Example Lane', city: 'Monroe', state: 'OH', postal_code: '45069' } });
    }
    if (n === '2') {
      return record({ location: { address_1: '10500 Montgomery Rd', city: 'Cincinnati', state: 'OH', postal_code: '45242' } });
    }
    throw new Error('registry answered 500');
  };

  // No gap: the throttle is the app's, not the test's.
  const tally = await npi.run({ store, lookup, gap: 0, log: { error() {} } });

  eqq('every provider due was looked up', asked.length, 3);
  eqq('one matched', tally.match, 1);
  eqq('one differed', tally.differs, 1);
  eqq('and one failed', tally.error, 1);
  eqq('every answer was written', written.length, 3);

  // A failed lookup is stored as a failure rather than skipped. Otherwise a
  // run that half breaks looks exactly like a run that found nothing, and
  // the next run cannot tell "we asked and it broke" from "we never asked".
  const bad3 = written.find((w) => w[0] === '3');
  eqq('a failure is recorded, not dropped', bad3[8], 'error');
  yes('with no address invented for it', bad3[3] === null);

  // The throttle exists and is the app's own, not something the caller has
  // to remember.
  yes('there is a gap between requests by default', npi.GAP_MS >= 250, `${npi.GAP_MS}ms`);

  // And the one that would have been the quiet disaster: this module must
  // never reach for the clustering.
  const src = require('fs').readFileSync(require.resolve('../src/npi.js'), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  yes('nothing in here rebuilds the clusters',
    !/clustering|rebuildClusters|cluster\(/.test(code));

  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
