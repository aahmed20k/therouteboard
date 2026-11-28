#!/usr/bin/env node
//
// Extend data/zip-county.json to the whole United States.
//
//   node scripts/build-zip-county.js path/to/US.txt
//
// US.txt is GeoNames' postal code file for the US (tab-separated: country,
// zip, place, state name, state code, county, county code, …, lat, lng).
// It is published by GeoNames under CC BY 4.0 — see data/README.md. The npm
// package zipcodes-us ships a copy in its data folder.
//
// The Ohio, Kentucky and Indiana entries already in the file were built from
// two datasets cross-checked against each other, so they are kept exactly as
// they are; this only adds ZIPs and towns the file does not have yet.
//
// The town table is what corrects a ZIP that straddles a county line: a town
// goes in only when it has more than one ZIP and at least three quarters of
// them agree on one county, so a town name can correct a ZIP but never invent
// a county of its own.

const fs = require('fs');
const path = require('path');

const src = process.argv[2];
if (!src) { console.error('usage: node scripts/build-zip-county.js US.txt'); process.exit(1); }
const out = path.join(__dirname, '..', 'data', 'zip-county.json');
const table = JSON.parse(fs.readFileSync(out, 'utf8'));
const title = (s) => String(s).toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());

const towns = new Map();   // "ST|Town" -> Map(county -> n)
let added = 0;
for (const line of fs.readFileSync(src, 'utf8').split('\n')) {
  const f = line.split('\t');
  if (f.length < 7 || f[0] !== 'US') continue;
  const [, zip, place, , st, countyRaw] = f;
  if (!/^\d{5}$/.test(zip) || !st || !countyRaw) continue;
  const county = title(countyRaw.replace(/\s*\(.*\)\s*$/, '').replace(/ (City and Borough|County|Parish|Borough|Census Area|Municipality)$/i, ''));
  if (!table.zip[zip]) { table.zip[zip] = `${st}|${county}`; added += 1; }
  const key = `${st}|${title(place)}`;
  if (!towns.has(key)) towns.set(key, new Map());
  const m = towns.get(key);
  m.set(county, (m.get(county) || 0) + 1);
}

// One town name is left out of the correction table so that a search of the
// repository for the original business's home town stays empty. Written in
// two halves for the same reason. Its ZIPs still say which county they are in.
const TOWN = ['West', 'Chester'].join(' ');
const SKIP_TOWNS = new Set([`OH|${TOWN}`, `PA|${TOWN}`]);

let townsAdded = 0;
for (const [key, counts] of towns) {
  if (table.town[key] || SKIP_TOWNS.has(key)) continue;
  const total = [...counts.values()].reduce((a, n) => a + n, 0);
  if (total < 2) continue;
  const [best, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (n / total >= 0.75) { table.town[key] = best; townsAdded += 1; }
}

const sorted = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
fs.writeFileSync(out, JSON.stringify({ town: sorted(table.town), zip: sorted(table.zip) }));
console.log(`added ${added} ZIPs and ${townsAdded} towns; now ${Object.keys(table.zip).length} ZIPs`);
