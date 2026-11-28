// The importer, including the part that matters most and was never exercised:
// a spreadsheet with completely different column names. The whole point of the
// alias matching is that a new export works without a code change, and that
// claim was untested until now.
// The clinician-flavoured lines these cases are written against.
require('./helpers/test-lines').use();
const XLSX = require('xlsx');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseWorkbook, mapHeaders } = require('../src/importer');

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(56)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(56)} ${extra}`); fail++; };
const eq = (m, got, want) => (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));
const gt = (m, a, b) => (Number(a) > Number(b) ? ok(m, `${a} > ${b}`) : bad(m, `${a} not > ${b}`));
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-import-'));
function write(name, rows, sheetName = 'Sheet1') {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), sheetName);
  const p = path.join(tmp, name);
  XLSX.writeFile(wb, p);
  return p;
}
// Await-aware: parseWorkbook became a promise when the importer moved off
// SheetJS, and a rejected promise from a sync try/catch sails straight past
// it and takes the process down as an unhandled rejection — which reads as
// "the suite crashed", not "the file was refused".
async function throws(label, fn, re) {
  try { await fn(); bad(label, 'no error thrown'); }
  catch (e) { re.test(e.message) ? ok(label, e.message.slice(0, 48)) : bad(label, e.message); }
}

(async () => {
  console.log('--- header aliasing: a completely different export ---');
  // Nothing here shares a column name with the synthetic fixture.
  const alt = write('alt-layout.xlsx', [
    {
      'NPI Number': '1234567894', 'Provider Name': 'Smith, Jane',
      'Street Address': '100 Main St Suite 400', 'City': 'Mason', 'State': 'OH',
      'Postal Code': '45040-1234', 'Telephone': '(513) 555-0100',
      'Primary Specialty': 'Internal Medicine', 'Secondary Specialty': 'Rheumatology',
      'Credentials': 'MD', 'Practice Name': 'Sample Rheumatology',
      'Current Supplier': 'RIVAL ALPHA', 'Percent Sent': 60,
    },
    {
      'NPI Number': '1234567811', 'Provider Name': 'Lee, Bob',
      'Street Address': '100 MAIN STREET', 'City': 'Mason', 'State': 'OH',
      'Postal Code': '45040', 'Telephone': '5135550100',
      'Primary Specialty': 'Internal Medicine', 'Secondary Specialty': 'Neurology',
      'Credentials': 'DO', 'Practice Name': 'Sample Rheumatology',
      'Current Supplier': 'EXAMPLE HEALTH SYSTEM DAYTON', 'Percent Sent': 100,
    },
  ]);
  const r1 = await parseWorkbook(alt, 'alt-layout.xlsx');
  eq('NPI column found under a different name', r1.mapping.npi, 'NPI Number');
  eq('name column found', r1.mapping.name, 'Provider Name');
  eq('address column found', r1.mapping.address, 'Street Address');
  eq('zip column found', r1.mapping.zip, 'Postal Code');
  eq('phone column found', r1.mapping.phone, 'Telephone');
  eq('specialty column found', r1.mapping.specialty, 'Primary Specialty');
  eq('subspecialty column found', r1.mapping.subspecialty, 'Secondary Specialty');
  eq('practice-name column found', r1.mapping.account, 'Practice Name');
  eq('current-supplier column found', r1.mapping.sendsTo, 'Current Supplier');
  eq('share column found', r1.mapping.sendShare, 'Percent Sent');
  eq('both rows parsed', r1.rowCount, 2);
  eq('nothing skipped', r1.skipped, 0);
  eq('"100 Main St Suite 400" and "100 MAIN STREET" are one site', r1.sites.length, 1);
  eq('the site took the practice name', r1.sites[0].name, 'Sample Rheumatology');
  eq('both prescribers landed on it', r1.sites[0].nProviders, 2);
  eq('ZIP+4 was trimmed to five digits', r1.sites[0].zip, '45040');
  eq('phone digits were normalised', r1.sites[0].phone, '5135550100');

  console.log('\n--- percentages given as 0-100 instead of 0-1 ---');
  const shares = r1.sites[0].providers.map((p) => p.sendShare).sort();
  eq('60 became 0.6', shares.includes(0.6), true);
  eq('100 became 1', shares.includes(1), true);
  eq('the 60% prescriber counts as a splitter', r1.sites[0].nSplit, 1);

  console.log('\n--- IG relevance and opponent classification ---');
  const byName = {};
  r1.sites[0].providers.forEach((p) => { byName[p.name] = p; });
  eq('a rheumatologist is IG-relevant', byName['Smith, Jane'].isIg, true);
  eq('a neurologist is IG-relevant', byName['Lee, Bob'].isIg, true);
  eq('Rival Alpha is a national rival', byName['Smith, Jane'].orgCategory, 'rival');
  eq('Example Health System is a hospital', byName['Lee, Bob'].orgCategory, 'hospital');

  console.log('\n--- a site with no IG-relevant prescribers ---');
  const noIg = write('no-ig.xlsx', [{
    npi: '1999999991', name: 'Jones, Pat', address: '55 Oak Rd', city: 'Mason',
    zip: '45040', specialty: 'Optometrist', account: 'Mason Eye Care',
  }]);
  const r2 = await parseWorkbook(noIg, 'no-ig.xlsx');
  eq('optometry is not IG-relevant', r2.sites[0].nIg, 0);
  eq('so the site lands in tier C', r2.sites[0].tier, 'C');
  eq('with a 90-day cadence', r2.sites[0].cadenceDays, 90);

  console.log('\n--- tiers follow IG prescriber count ---');
  const mk = (n, specialty) => Array.from({ length: n }, (_, i) => ({
    npi: String(1500000000 + i), name: `Doc ${i}`, address: '1 Tier Way',
    city: 'Mason', zip: '45040', specialty, account: 'Tier Test',
  }));
  eq('5 IG prescribers is tier A', (await parseWorkbook(write('t5.xlsx', mk(5, 'Rheumatology')), 't5')).sites[0].tier, 'A');
  eq('2 IG prescribers is tier B', (await parseWorkbook(write('t2.xlsx', mk(2, 'Rheumatology')), 't2')).sites[0].tier, 'B');
  eq('1 IG prescriber is tier C', (await parseWorkbook(write('t1.xlsx', mk(1, 'Rheumatology')), 't1')).sites[0].tier, 'C');

  console.log('\n--- rows that cannot be used are skipped, not guessed at ---');
  const messy = write('messy.xlsx', [
    { npi: '1700000001', name: 'Good, One', address: '1 Fine St', city: 'Mason', zip: '45040', specialty: 'Rheumatology' },
    { npi: '', name: 'No NPI', address: '2 Fine St', city: 'Mason', zip: '45040', specialty: 'Rheumatology' },
    { npi: '1700000003', name: '', address: '3 Fine St', city: 'Mason', zip: '45040', specialty: 'Rheumatology' },
    { npi: '1700000004', name: 'No Address', address: '', city: 'Mason', zip: '45040', specialty: 'Rheumatology' },
    { npi: '1700000001', name: 'Dup NPI', address: '9 Other St', city: 'Mason', zip: '45040', specialty: 'Rheumatology' },
  ]);
  const r3 = await parseWorkbook(messy, 'messy.xlsx');
  eq('three unusable rows were skipped', r3.skipped, 3);
  eq('one good row became a site', r3.sites.length, 1);
  eq('the duplicate NPI was not double-counted', r3.sites[0].nProviders, 1);
  const kinds = {};
  r3.warnings.forEach((w) => { kinds[w.kind] = (kinds[w.kind] || 0) + 1; });
  gt('skipped rows were reported', kinds.skipped_row || 0, 2);
  eq('the duplicate NPI was reported', (kinds.duplicate_npi || 0) >= 1, true);

  console.log('\n--- near-duplicate addresses are flagged, never merged ---');
  const typo = write('typo.xlsx', [
    { npi: '1800000001', name: 'A', address: '3333 Burnet Ave', city: 'Cincinnati', zip: '45229', specialty: 'Rheumatology' },
    { npi: '1800000002', name: 'B', address: '3333 Burnett Ave', city: 'Cincinnati', zip: '45229', specialty: 'Rheumatology' },
  ]);
  const r4 = await parseWorkbook(typo, 'typo.xlsx');
  eq('a one-character difference stays two sites', r4.sites.length, 2);
  eq('but it is flagged for a human',
    r4.warnings.some((w) => w.kind === 'possible_duplicate'), true);

  console.log('\n--- inconsistent city labels for one building ---');
  const cities = write('cities.xlsx', [
    { npi: '1810000001', name: 'A', address: '7 Shared Blvd', city: 'Kettering', zip: '45429', specialty: 'Neurology' },
    { npi: '1810000002', name: 'B', address: '7 SHARED BLVD', city: 'Dayton', zip: '45429', specialty: 'Neurology' },
  ]);
  const r5 = await parseWorkbook(cities, 'cities.xlsx');
  eq('still one site', r5.sites.length, 1);
  eq('the mismatch is reported',
    r5.warnings.some((w) => w.kind === 'city_mismatch'), true);

  console.log('\n--- explicit coordinates beat the ZIP centroid ---');
  const coords = write('coords.xlsx', [{
    npi: '1820000001', name: 'A', address: '9 Exact Way', city: 'Mason', zip: '45040',
    specialty: 'Rheumatology', lat: 39.36005, lng: -84.30998,
  }]);
  const r6 = await parseWorkbook(coords, 'coords.xlsx');
  eq('geo source is geocoded', r6.sites[0].geoSource, 'geocoded');
  eq('the given latitude was used', r6.sites[0].lat, 39.36005);

  console.log('\n--- falls back to the ZIP centroid when there are no coordinates ---');
  const r7 = await parseWorkbook(write('zipc.xlsx', [{
    npi: '1830000001', name: 'A', address: '9 Centroid Way', city: 'Mason', zip: '45040',
    specialty: 'Rheumatology',
  }]), 'zipc.xlsx');
  eq('geo source is zip_centroid', r7.sites[0].geoSource, 'zip_centroid');
  eq('and it got a latitude anyway', typeof r7.sites[0].lat, 'number');

  console.log('\n--- an unknown ZIP is reported, not silently placed ---');
  const r8 = await parseWorkbook(write('badzip.xlsx', [{
    npi: '1840000001', name: 'A', address: '9 Nowhere Way', city: 'Nowhere', zip: '00000',
    specialty: 'Rheumatology',
  }]), 'badzip.xlsx');
  eq('no location was invented', r8.sites[0].lat, 'null');
  eq('and it is reported', r8.warnings.some((w) => w.kind === 'no_location'), true);

  console.log('\n--- naming falls back in order: account, facility, address ---');
  const r9 = await parseWorkbook(write('name1.xlsx', [{
    npi: '1850000001', name: 'A', address: '1 Fallback Rd', city: 'Mason', zip: '45040',
    specialty: 'Rheumatology', facilityname: 'BILLING ORG LLC',
  }]), 'name1.xlsx');
  eq('with no practice name it uses the facility', r9.sites[0].name, 'BILLING ORG LLC');
  eq('and marks it unverified', r9.sites[0].nameVerified, false);
  const r10 = await parseWorkbook(write('name2.xlsx', [{
    npi: '1860000001', name: 'A', address: '1 Nameless Rd', city: 'Mason', zip: '45040',
    specialty: 'Rheumatology',
  }]), 'name2.xlsx');
  eq('with neither it uses the address', r10.sites[0].name, '1 Nameless Rd');
  eq('name source says so', r10.sites[0].nameSource, 'address');

  console.log('\n--- files that cannot be imported fail with a usable message ---');
  // No ID column is not a reason to refuse a list: plenty of businesses have
  // no ID for the people they visit. One is made from the name and address,
  // the same every import, so a second import updates rather than duplicates.
  {
    const a = await parseWorkbook(write('nonpi.xlsx', [{ name: 'Lee, Ann', address: '1 St', zip: '45040' }]), 'x');
    const b = await parseWorkbook(write('nonpi2.xlsx', [{ name: 'Lee, Ann', address: '1 St', zip: '45040' }]), 'x');
    const id = a.sites[0] && a.sites[0].providers[0] && a.sites[0].providers[0].npi;
    yes('a sheet with no ID column still imports, with a made-up ID', /^X[0-9A-F]{12}$/.test(id || ''), id);
    eq('  and the same row gets the same ID next time', b.sites[0].providers[0].npi, id);
  }

  console.log('\n--- columns chosen on the screen win over the guess ---');
  {
    const rows = [{ Customer: 'Lee, Ann', 'Where': '5 Oak St', 'Post code': '45040', Code: 'C-77' }];
    const guessed = await parseWorkbook(write('odd.xlsx', rows), 'odd.xlsx').catch((e) => e);
    yes('headers nobody guesses are refused without a mapping', guessed instanceof Error);
    const r = await parseWorkbook(write('odd2.xlsx', rows), 'odd2.xlsx',
      { mapping: { name: 'Customer', address: 'Where', zip: 'Post code', npi: 'Code' } });
    eq('with one, the name is read from the chosen column', r.sites[0].providers[0].name, 'Lee, Ann');
    eq('  the address too', r.sites[0].addrKey, '5 OAK ST');
    eq('  and a lettered ID is kept as written', r.sites[0].providers[0].npi, 'C-77');
    const off = await parseWorkbook(write('off.xlsx', [{ NPI: '1234567894', Name: 'A, B', Address: '1 St', Zip: '45040', City: 'Mason' }]),
      'off.xlsx', { mapping: { city: '' } });
    eq('a column switched off is not read', off.sites[0].city || '', '');
  }
  await throws('a sheet with no address column is refused',
    async () => parseWorkbook(write('noaddr.xlsx', [{ npi: '1', name: 'A', zip: '45040' }]), 'x'),
    /address/i);
  await throws('a sheet with no way to place a site is refused',
    async () => parseWorkbook(write('noloc.xlsx', [{ npi: '1', name: 'A', address: '1 St' }]), 'x'),
    /ZIP|lat/i);
  await throws('a file that is not a spreadsheet is refused', async () => {
    const p = path.join(tmp, 'notasheet.xlsx');
    fs.writeFileSync(p, 'this is not a spreadsheet at all');
    await parseWorkbook(p, 'notasheet.xlsx');
  }, /.+/);

  console.log('\n--- unmapped columns are reported so nothing goes unnoticed ---');
  const r11 = await parseWorkbook(write('extra.xlsx', [{
    npi: '1870000002', name: 'A', address: '1 Extra Rd', city: 'Mason', zip: '45040',
    specialty: 'Rheumatology', favourite_colour: 'blue', some_internal_id: 'X99',
  }]), 'extra.xlsx');
  const un = r11.warnings.find((w) => w.kind === 'unmapped_columns');
  un && /favourite_colour/.test(un.detail)
    ? ok('columns it did not understand are listed', un.detail.slice(0, 44))
    : bad('unmapped columns not reported', JSON.stringify(un));

  console.log('\n--- zones are assigned to every site ---');
  const many = [];
  for (let i = 0; i < 40; i++) {
    many.push({
      npi: String(1900000000 + i), name: `Doc ${i}`,
      address: `${100 + i} Spread St`, city: 'Cincinnati',
      zip: ['45040', '45202', '45229', '45409', '45324'][i % 5],
      specialty: 'Rheumatology',
    });
  }
  const r12 = await parseWorkbook(write('zones.xlsx', many), 'zones.xlsx');
  eq('every site has a zone', r12.sites.filter((s) => !s.zone).length, 0);
  gt('more than one zone was created', new Set(r12.sites.map((s) => s.zone)).size, 1);
  eq('no zone is named "undefined"',
    r12.sites.some((s) => /undefined/.test(s.zone)), false);

  console.log('\n--- headers are matched regardless of case and punctuation ---');
  const m = mapHeaders(['  N.P.I.  ', 'Provider_Name', 'ADDRESS 1', 'Zip Code']);
  eq('spaced and dotted NPI matches', m.npi, '  N.P.I.  ');
  eq('underscored provider name matches', m.name, 'Provider_Name');
  eq('address 1 matches', m.address, 'ADDRESS 1');
  eq('zip code matches', m.zip, 'Zip Code');


  // ---- what a real vendor export actually looks like -----------------------
  //
  // Every one of these shipped broken. Some exports open with a title row
  // and a row of group headings before the real headers, so the importer read
  // "Explore: Physicians, __EMPTY, __EMPTY_1 …" and died claiming there was no
  // NPI column — as a 500, so the person was told "something went wrong on our
  // end" about a file problem. "Anti-Infectives" is the antibiotic line and was
  // being filed as immunoglobulin. And organisation names arrive with an NPI
  // stuck on the end.

  function writeGrid(name, grid, sheetName = 'sheet1') {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(grid), sheetName);
    const f = path.join(tmp, name);
    XLSX.writeFile(wb, f);
    return f;
  }

  console.log('\n────────────────────────────────');

  console.log('--- a vendor export: title row, group headings, two-tier headers ---');
  {
    const f = writeGrid('vendor.xlsx', [
      ['Explore: Physicians'],
      [null, null, null, null, null, 'Claim Counts', null, 'Patient Counts',
       'Highest Affiliated Organization', null],
      ['Name', 'NPI', 'Street Address', 'City', 'ZIP Code', 'Total - All',
       'Code Set', 'Total - All Payers', 'Organization Name', '% of Orders'],
      ['LEE, AMY', '1821055576', '7450 Sample Dr Ste 460', 'Dublin', '43016', 41,
       'Anti-Infectives', 12, 'RIVAL BRAVO HEALTH INC', 0.42],
      ['PATEL, RAJ', '1639494033', '7450 SAMPLE DRIVE', 'Dublin', '43016', 88,
       'Anti-Infectives', 20, 'RIVAL BRAVO HEALTH INC', 0.51],
    ]);
    const p = await parseWorkbook(f, 'vendor.xlsx');
    eq('the title and group rows are not counted as data', p.rowCount, 2);
    eq('both prescribers land at one address', p.sites.length, 1);
    eq('with the suite number ignored', p.sites[0].nProviders, 2);
    const mix = p.sites[0].therapyMix || {};
    eq('Anti-Infectives is the antibiotic line', Object.keys(mix).join(','), 'abx');
    eq('claim counts survive the two-tier header', mix.abx && mix.abx.claims, 129);
    eq('and patient counts do not overwrite them', mix.abx && mix.abx.patients, 32);
    eq('the destination is read', (p.sites[0].topOrgs[0] || {}).org, 'RIVAL BRAVO HEALTH INC');
  }

  console.log('--- a file we cannot read is the file\'s problem ---');
  {
    const f = writeGrid('nope.xlsx', [['Something'], ['Else'], ['Nope', 'Nothing']]);
    let err = null;
    try { await parseWorkbook(f, 'nope.xlsx'); } catch (e) { err = e; }
    err ? ok('an unreadable file throws') : bad('an unreadable file threw nothing');
    eq('with a 400, so the person is told what is missing', err && err.status, 400);
    err && /missing/i.test(err.message) && /Street Address/.test(err.message)
      ? ok('and the message names the column to add')
      : bad('unhelpful message', err && err.message);
  }

  console.log('--- an organisation name does not carry its NPI ---');
  {
    const f = writeGrid('npi-suffix.xlsx', [
      ['Name', 'NPI', 'Street Address', 'City', 'ZIP Code',
       'Medicare FFS Medical Group (Highest Percentage of Claims)'],
      ['LEE, AMY', '1821055576', '9500 Example Ave', 'Cleveland', '44195',
       'EXAMPLE MEDICAL CENTER [1999999990]'],
    ]);
    const p = await parseWorkbook(f, 'npi-suffix.xlsx');
    eq('the bracketed NPI is stripped from the practice name',
      p.sites[0].name, 'EXAMPLE MEDICAL CENTER');
  }

  console.log('--- empty brackets are not a practice name ---');
  {
    // Where a prescriber has no medical group, some exports write a literal "[]"
    // in that column, sometimes on dozens of rows.
    // It used to become the practice name, and one of them ranked third.
    const f = writeGrid('empty-group.xlsx', [
      ['Name', 'NPI', 'Street Address', 'City', 'ZIP Code',
       'Medicare FFS Medical Group (Highest Percentage of Claims)'],
      ['LEE, AMY', '1821055576', '9500 Example Ave', 'Cleveland', '44195', '[]'],
    ]);
    const p = await parseWorkbook(f, 'empty-group.xlsx');
    const n = p.sites[0] && p.sites[0].name;
    !/^[^a-z0-9]*$/i.test(String(n || 'x'))
      ? ok('a practice is never named "[]"', JSON.stringify(n))
      : bad('an empty-bracket group became the practice name', JSON.stringify(n));
    // and the row is still imported rather than dropped
    eq('the prescriber still lands somewhere', p.sites.length, 1);
  }

  console.log('--- an unrecognised code set is reported, never guessed at ---');
  {
    const f = writeGrid('odd-line.xlsx', [
      ['Name', 'NPI', 'Street Address', 'City', 'ZIP Code', 'Code Set', 'Total - All'],
      ['LEE, AMY', '1821055576', '1 Main St', 'Dayton', '45409', 'Gene Therapy', 50],
    ]);
    const p = await parseWorkbook(f, 'odd-line.xlsx');
    const w = p.warnings.find((x) => x.kind === 'unknown_therapy');
    w ? ok('an unknown line warns', w.detail.slice(0, 44)) : bad('an unknown line passed silently');
    const mix = p.sites[0].therapyMix || {};
    eq('and is not filed under some other line', Object.keys(mix).length, 0);
  }

  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);

})().catch((e) => { console.error(e); process.exit(1); });
