// A synthetic contact list, big enough to test against. Every name, phone
// number, NPI and street in it is made up.
//
// It generates a workbook in a typical vendor layout:
// one merged sheet, roughly 240 practices across 790 prescriber rows, spread
// over the Cincinnati–Dayton territory the app is built for.
//
// The awkward cases are deliberate, because they are what the suites actually
// exercise:
//   - two practices sharing one address (a medical park) so clustering has
//     something to merge
//   - a handful with no usable address, so geocoding has something to fail on
//   - the same prescriber at two practices, so dedupe has something to catch
//   - a spread of PercentageSent, so "already splits their business" is true
//     of some and not others
//   - specialities on and off our lines, so the therapy filter has both
//
// ZIPs stay inside Ohio, Kentucky and Indiana. data/zip-county.json only
// covers those three states, and a ZIP outside them leaves a site with no
// county, which takes the zone assertions down with it.
//
//   node test/fixtures-big.js [outfile]
//
// Writes test/fixtures/big.xlsx by default. Deterministic: the same file
// every time, so a count that passes today passes tomorrow.

const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');

const COLS = ['Account', 'Rndrng_NPI', 'Name', 'PrimaryLast', 'Address', 'Speciality',
  'Subspeciality', 'City', 'ZipCode', 'Phone', 'Codeset', 'FacilityName',
  'OrganizationSent', 'PercentageSent', 'Grd_yr', 'gndr', 'Cred', 'Med_sch', 'CityTown'];

// Real towns and real ZIPs for them, because the importer looks the ZIP up in
// data/zip-county.json to find the county, and the county is the zone.
const TOWNS = [
  ['CINCINNATI', 45219], ['CINCINNATI', 45229], ['CINCINNATI', 45236],
  ['CINCINNATI', 45242], ['CINCINNATI', 45246], ['NORWOOD', 45212],
  ['BLUE ASH', 45242], ['MASON', 45040], ['MONROE', 45050],
  ['HAMILTON', 45013], ['FAIRFIELD', 45014], ['MIDDLETOWN', 45044],
  ['LEBANON', 45036], ['DAYTON', 45404], ['DAYTON', 45409],
  ['KETTERING', 45420], ['KETTERING', 45429], ['CENTERVILLE', 45459],
  ['BEAVERCREEK', 45431], ['SPRINGFIELD', 45504], ['XENIA', 45385],
  ['TROY', 45373], ['PIQUA', 45356], ['OXFORD', 45056],
  ['FLORENCE', 41042], ['COVINGTON', 41011], ['LAWRENCEBURG', 47025],
];

// On our lines and off them, so the therapy filter has both sides to show.
const ON_LINE = [
  ['Allergy & Immunology', 'Clinical Immunology'],
  ['Neurology', 'Neuromuscular Medicine'],
  ['Rheumatology', ''],
  ['Gastroenterology', ''],
  ['Pulmonary Disease', ''],
  ['Pediatrics', 'Pediatric Hematology-Oncology'],
  ['Hematology/Oncology', ''],
  ['Infectious Disease', ''],
];
const OFF_LINE = [
  ['Dermatology', ''], ['Orthopedic Surgery', ''], ['Ophthalmology', ''],
  ['Emergency Medicine', ''], ['Family Practice', ''], ['Radiology', ''],
];

const RIVALS = ['RIVAL ALPHA', 'RIVAL BRAVO HEALTH INC', 'RIVAL CHARLIE', 'RIVAL DELTA',
  'RIVAL ECHO', 'RIVAL FOXTROT', 'RIVAL NOVEMBER'];

const SURNAMES = ['PATEL', 'NGUYEN', 'OKAFOR', 'SCHMIDT', 'ROSSI', 'KOVAC', 'HALE',
  'ABBOTT', 'DIAZ', 'MOREAU', 'LINDQVIST', 'BRENNAN', 'TAKAHASHI', 'SILVA',
  'OBRIEN', 'KUMAR', 'FISCHER', 'WALSH', 'IVERSEN', 'DUBOIS', 'NOVAK', 'REYES'];
const FIRSTS = ['MARA', 'JUNO', 'ELIAS', 'NILS', 'PRIYA', 'OSCAR', 'LENA', 'RUSS',
  'IVO', 'TESS', 'ARNE', 'SOFIA', 'HUGO', 'NADIA', 'PAVEL', 'CLARA'];

// A tiny deterministic generator. Math.random would give a different file on
// every run, and then a count that passed today could fail tomorrow for no
// reason anybody could reconstruct.
let seed = 20261122;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const pick = (a) => a[Math.floor(rnd() * a.length)];

// The NPI check: Luhn over the prefix 80840 and the ten digits.
function npiValid(n) {
  const s = `80840${n}`;
  let tot = 0;
  for (let i = 0; i < s.length; i += 1) {
    let d = Number(s[s.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    tot += d;
  }
  return tot % 10 === 0;
}
const between = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

function build({ practices = 240, providers = 790 } = {}) {
  const sites = [];
  for (let i = 0; i < practices; i += 1) {
    const [city, zip] = TOWNS[i % TOWNS.length];
    // Every twelfth practice shares the previous one's address: a medical
    // park with two groups in it, which is what gives clustering something
    // real to merge rather than a field of evenly spaced dots.
    const shared = i > 0 && i % 12 === 0 ? sites[i - 1] : null;
    // And every fortieth has no usable address at all. Geocoding has to have
    // something to fail on, and "no coordinates" has to stay a state the map
    // and the route builder both survive.
    const blank = i % 40 === 39;
    sites.push({
      account: `${city.replace(/\b\w/g, (c) => c.toUpperCase())} Group ${i + 1}`,
      facility: `${pick(SURNAMES)} ${pick(['MEDICAL', 'SPECIALTY', 'FAMILY', 'CLINIC'])}`
        + ` ASSOCIATES ${i + 1}`,
      address: blank ? '' : (shared ? shared.address : `${between(100, 9800)} `
        + `${pick(['MAIN', 'OAK', 'MAPLE', 'SMITH', 'CEDAR', 'ELM'])} `
        + `${pick(['ST', 'RD', 'BLVD', 'AVE'])}`),
      city: blank ? '' : city,
      zip: blank ? '' : zip,
      phone: `513555${String(1000 + i).slice(-4)}`,
      // Whether anybody here sends to a competitor, decided per practice
      // rather than per prescriber.
      //
      // It used to be an 80% roll on each prescriber, which sounds like a
      // spread and is not one: a practice with three prescribers came out
      // clean less than one time in a hundred, so every practice in the file
      // was rival-facing and the opportunity filter had nothing to narrow
      // down. Roughly a third send nothing elsewhere, which is the shape of
      // the real list and gives "nobody here sends anywhere else" — the most
      // interesting thing a rep can be told — something to be true of.
      loyal: rnd() < 0.32,
    });
  }

  const rows = [];
  let npi = 1200000000;
  for (let i = 0; i < providers; i += 1) {
    const site = sites[i % sites.length];
    // Three quarters on our lines, which is roughly the real mix and leaves
    // the therapy filter something to hide.
    const [spec, sub] = rnd() < 0.75 ? pick(ON_LINE) : pick(OFF_LINE);
    npi += between(1, 97);
    // Never a number that could be somebody's real NPI: a real one carries a
    // Luhn check digit, so step past any that would pass the check.
    while (npiValid(npi)) npi += 1;
    rows.push({
      Account: site.account,
      Rndrng_NPI: npi,
      Name: `${pick(SURNAMES)}, ${pick(FIRSTS)}`,
      PrimaryLast: 0,
      Address: site.address,
      Speciality: spec,
      Subspeciality: sub,
      City: site.city,
      ZipCode: site.zip,
      Phone: site.phone,
      Codeset: 'IG_Expanded',
      FacilityName: site.facility,
      // Some already send everything elsewhere, some split it, some send
      // nothing — which is the whole basis of "8 of 9 already split their
      // business" on the rep's screen.
      OrganizationSent: site.loyal ? '' : (rnd() < 0.85 ? pick(RIVALS) : ''),
      PercentageSent: site.loyal ? '' : (rnd() < 0.85 ? Number(rnd().toFixed(2)) : ''),
      Grd_yr: between(1978, 2018),
      gndr: rnd() < 0.5 ? 'M' : 'F',
      Cred: pick(['MD', 'DO', 'NP', 'PA']),
      Med_sch: 'OTHER',
      CityTown: site.city,
    });
  }

  // The same prescriber at a second practice. Dedupe has to have something to
  // catch, and "this person works Tuesdays at the other office" is ordinary.
  for (let k = 0; k < 8; k += 1) {
    const src = rows[k * 7];
    const other = sites[(k * 13 + 5) % sites.length];
    rows.push({
      ...src,
      Account: other.account,
      FacilityName: other.facility,
      Address: other.address,
      City: other.city,
      ZipCode: other.zip,
      Phone: other.phone,
    });
  }

  return rows;
}

function write(outfile) {
  const rows = build();
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb, XLSX.utils.json_to_sheet(rows, { header: COLS }), 'IG_MERGED',
  );
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  XLSX.writeFile(wb, outfile);
  const practices = new Set(rows.map((r) => `${r.FacilityName}|${r.Address}`)).size;
  return { rows: rows.length, practices, outfile };
}

const DEFAULT_OUT = path.join(__dirname, 'fixtures', 'big.xlsx');

if (require.main === module) {
  const out = process.argv[2] || DEFAULT_OUT;
  const r = write(out);
  console.log(`wrote ${r.outfile}: ${r.rows} prescriber rows, ${r.practices} practices`);
}

module.exports = { build, write, DEFAULT_OUT, COLS };
