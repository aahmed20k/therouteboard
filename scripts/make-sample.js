#!/usr/bin/env node
//
// The sample list a new install can import to see the app working.
//
//   node scripts/make-sample.js
//
// Writes public/samples/acme-offices.csv: the offices and contacts of a
// made-up company, Acme Field Services. Every name, street, phone number and
// ID in it is invented. It is built from the same deterministic generator as
// the test fixture, but with plain column names and a mix of product lines, so
// it also shows what an ordinary spreadsheet import looks like.
//
// The file is committed; run this again only to change it.

const fs = require('fs');
const path = require('path');
const { build } = require('../test/fixtures-big');

// A spread of lines, so the product line filter and the cheat sheets have
// something to show. Chosen from the specialty, the way a real list would be.
const LINE_FOR = [
  [/Immunology|Neuromuscular/, 'Immunology'], [/Rheumatology/, 'Anti-inflammatory'],
  [/Gastro/, 'Nutrition'], [/Pulmonary/, 'Pulmonology'], [/Infectious/, 'Anti-infectives'],
  [/Neurology/, 'Neurology'], [/Hematology/, 'Immunology'],
];

const KINDS = ['Family Practice', 'Specialty Clinic', 'Medical Group', 'Health Partners',
  'Physicians', 'Care Center'];
const title = (t) => String(t).toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
// "MASON Group 14" in the generator becomes "Mason Specialty Clinic 14": a
// name a person can say, with the number left on so nobody takes it for real.
const officeName = (account) => {
  const m = String(account).match(/^(.*) Group (\d+)$/);
  if (!m) return account;
  return `${title(m[1])} ${KINDS[Number(m[2]) % KINDS.length]} ${m[2]}`;
};

const rows = build({ practices: 120, providers: 400 });
const out = rows.map((r) => {
  const line = (LINE_FOR.find(([re]) => re.test(`${r.Speciality} ${r.Subspeciality}`)) || [])[1] || '';
  return {
    Office: officeName(r.Account),
    'Legal name': r.FacilityName,
    ID: r.Rndrng_NPI,
    Name: title(r.Name),
    Credential: r.Cred,
    Address: r.Address,
    City: r.City,
    State: Number(r.ZipCode) >= 47000 ? 'IN' : Number(r.ZipCode) < 43000 ? 'KY' : 'OH',
    ZIP: r.ZipCode,
    Phone: r.Phone,
    Specialty: r.Speciality,
    'Product line': line,
    Volume: line ? 20 + (Number(String(r.Rndrng_NPI).slice(-3)) % 180) : '',
    'Uses now': r.OrganizationSent,
    Share: r.PercentageSent,
  };
});

const cols = Object.keys(out[0]);
const cell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = [cols.join(','), ...out.map((o) => cols.map((c) => cell(o[c])).join(','))].join('\n') + '\n';
const file = path.join(__dirname, '..', 'public', 'samples', 'acme-offices.csv');
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, csv);
console.log(`wrote ${file}: ${out.length} rows`);
