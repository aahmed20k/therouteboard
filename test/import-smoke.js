// A diagnostic, not a test: it prints what the importer made of a real
// provider list. Not in run-all.sh, because it needs a file that only exists
// on the machine the list was exported to.
//
// The path is an argument or an environment variable now rather than one
// absolute path baked in. The old comment claimed it was relative and it was
// not, which is the kind of lie a comment tells once and then keeps telling.
//
//   node test/import-smoke.js [path-to-workbook]
//   RB_FIXTURE=/path/to/book.xlsx node test/import-smoke.js
const path = require('path');
const fs = require('fs');
const { parseWorkbook } = require('../src/importer');

const file = process.argv[2] || process.env.RB_FIXTURE || 'test/fixtures/big.xlsx';
if (!fs.existsSync(file)) {
  console.error(`No workbook at ${file}.`);
  console.error('Pass one as an argument or set RB_FIXTURE.');
  process.exit(2);
}

(async () => {
const r = await parseWorkbook(file, path.basename(file));
console.log('rows', r.rowCount, '| skipped', r.skipped, '| sites', r.sites.length);
console.log('providers rolled up:', r.sites.reduce((a,s)=>a+s.nProviders,0));
console.log('IG:', r.sites.reduce((a,s)=>a+s.nIg,0), '| splitters:', r.sites.reduce((a,s)=>a+s.nSplit,0));
console.log('mapping:', JSON.stringify(r.mapping));
const zones = {}; r.sites.forEach(s=>zones[s.zone]=(zones[s.zone]||0)+1);
console.log('\nzones:', Object.entries(zones).sort((a,b)=>b[1]-a[1]).map(([k,v])=>k+':'+v).join('  '));
const tiers = {}; r.sites.forEach(s=>tiers[s.tier]=(tiers[s.tier]||0)+1);
console.log('tiers:', tiers);
const srcs = {}; r.sites.forEach(s=>srcs[s.nameSource]=(srcs[s.nameSource]||0)+1);
console.log('name sources:', srcs);
const noGeo = r.sites.filter(s=>!s.lat).length;
console.log('sites without coordinates:', noGeo);
const wk = {}; r.warnings.forEach(w=>wk[w.kind]=(wk[w.kind]||0)+1);
console.log('\nwarning kinds:', wk);
console.log('\nsample warnings:');
['possible_duplicate','city_mismatch','duplicate_npi'].forEach(k=>{
  r.warnings.filter(w=>w.kind===k).slice(0,3).forEach(w=>console.log('  ['+k+']', w.detail));
});
console.log('\nTOP 8 SITES');
r.sites.slice(0,8).forEach(s=>console.log(`  IG ${s.nIg}/${s.nProviders} split ${s.nSplit} ${s.domCategory.padEnd(9)} ${s.zone.padEnd(14)} ${s.name.slice(0,42)}`));
})().catch((e) => { console.error(e); process.exit(1); });
