#!/usr/bin/env node
//
// The sample list a new install can import to see the app working.
//
//   node scripts/make-sample.js
//
// Writes public/samples/acme-offices.csv: the offices and contacts of a
// made-up business-supplies company, Acme Field Services, whose reps visit law
// firms, dental offices, schools and the like. Every name, street, phone
// number and ID in it is invented; the towns and ZIP codes are real, because
// that is what puts an office on the map and in a county.
//
// Deterministic: the same file every run. Committed; run this again only to
// change it.

const fs = require('fs');
const path = require('path');

let seed = 20261128;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const between = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

const TOWNS = [
  ['Cincinnati', 'OH', 45202], ['Cincinnati', 'OH', 45219], ['Cincinnati', 'OH', 45236],
  ['Blue Ash', 'OH', 45242], ['Mason', 'OH', 45040], ['Monroe', 'OH', 45050],
  ['Hamilton', 'OH', 45013], ['Fairfield', 'OH', 45014], ['Middletown', 'OH', 45044],
  ['Lebanon', 'OH', 45036], ['Dayton', 'OH', 45402], ['Dayton', 'OH', 45409],
  ['Kettering', 'OH', 45429], ['Centerville', 'OH', 45459], ['Beavercreek', 'OH', 45431],
  ['Springfield', 'OH', 45504], ['Florence', 'KY', 41042], ['Covington', 'KY', 41011],
  ['Lawrenceburg', 'IN', 47025],
];
// [industry, what the office is called, the lines it usually buys]
const KINDS = [
  ['Law firm', 'Law Group', ['print', 'furniture', 'breakroom']],
  ['Accounting firm', 'Accounting', ['print', 'furniture']],
  ['Dental office', 'Dental', ['cleaning', 'breakroom']],
  ['Medical office', 'Family Medicine', ['cleaning', 'breakroom']],
  ['School', 'Academy', ['safety', 'cleaning', 'breakroom']],
  ['Insurance agency', 'Insurance', ['print', 'furniture']],
  ['Real estate office', 'Realty', ['print', 'furniture']],
  ['Architecture firm', 'Design Studio', ['print', 'furniture']],
  ['Veterinary clinic', 'Animal Hospital', ['cleaning', 'breakroom']],
  ['Construction company', 'Builders', ['safety']],
  ['Warehouse', 'Logistics', ['safety', 'cleaning']],
];
const LINE_NAME = {
  print: 'Printers and copiers', furniture: 'Office furniture', breakroom: 'Break room',
  cleaning: 'Cleaning and janitorial', safety: 'Safety and first aid',
};
const STREETS = ['Main St', 'Oak Ave', 'Maple Dr', 'Cedar Rd', 'Elm St', 'Pine Blvd', 'Walnut Way',
  'Birch Ln', 'Hickory Pkwy', 'Sycamore Ct'];
const FIRST = ['Mara', 'Juno', 'Elias', 'Nils', 'Priya', 'Oscar', 'Lena', 'Russ', 'Tess', 'Arne',
  'Sofia', 'Hugo', 'Nadia', 'Pavel', 'Clara', 'Dev', 'Iris', 'Theo'];
const LAST = ['Patel', 'Nguyen', 'Okafor', 'Schmidt', 'Rossi', 'Kovac', 'Hale', 'Abbott', 'Diaz',
  'Moreau', 'Lindqvist', 'Brennan', 'Takahashi', 'Silva', 'Kumar', 'Fischer', 'Walsh', 'Novak'];
const TITLES = ['Office manager', 'Owner', 'Partner', 'Facilities lead', 'Purchasing', 'Principal'];
const RIVALS = ['Rival Alpha', 'Rival Bravo', 'Rival Charlie', 'Rival Delta', 'Rival Echo'];

const rows = [];
let id = 10000;
for (let i = 1; i <= 110; i += 1) {
  const [town, st, zip] = TOWNS[i % TOWNS.length];
  const [industry, noun, buys] = KINDS[(i * 7) % KINDS.length];
  const office = `${town} ${noun} ${i}`;
  const address = `${between(100, 9800)} ${pick(STREETS)}`;
  const phone = `513-555-${String(100 + (i % 100)).padStart(4, '0')}`;
  const loyal = rnd() < 0.3;
  const people = between(1, 5);
  for (let k = 0; k < people; k += 1) {
    id += between(1, 9);
    const line = rnd() < 0.85 ? pick(buys) : '';
    rows.push({
      Office: office,
      ID: `AC-${id}`,
      Name: `${pick(LAST)}, ${pick(FIRST)}`,
      Title: pick(TITLES),
      Address: address,
      City: town,
      State: st,
      ZIP: String(zip).padStart(5, '0'),
      Phone: phone,
      Industry: industry,
      'Product line': line ? LINE_NAME[line] : '',
      'Monthly spend': line ? between(2, 60) * 50 : '',
      'Uses now': !line || loyal ? '' : (rnd() < 0.7 ? pick(RIVALS) : ''),
      Share: !line || loyal ? '' : (between(20, 100) / 100).toFixed(2),
    });
  }
}

const cols = Object.keys(rows[0]);
const cell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = `${[cols.join(','), ...rows.map((o) => cols.map((c) => cell(o[c])).join(','))].join('\n')}\n`;
const file = path.join(__dirname, '..', 'public', 'samples', 'acme-offices.csv');
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, csv);
console.log(`wrote ${file}: ${rows.length} contacts at 110 offices`);
