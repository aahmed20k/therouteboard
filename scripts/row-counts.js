#!/usr/bin/env node
//
// Every table, and how many rows are in it.
//
// Rule 1 of the 2.0 brief: run this on a restored copy of production before
// the migrations and again after, and show both. Any table that lost rows is
// a stop-and-tell-me. The migrations are all additive, so the correct result
// is that every number is identical and the only difference is new tables
// appearing with zero rows.
//
//   node scripts/row-counts.js                  → a table, for reading
//   node scripts/row-counts.js --json > a.json  → for diffing
//   node scripts/row-counts.js --before a.json  → compare against an earlier run
//
// Counts with count(*) rather than the planner's estimate in pg_class:
// reltuples is approximate and drifts between vacuums, and "approximately
// the same number of rows" is not what Rule 1 asks for.

require('dotenv').config();

const db = require('../src/db');

async function counts() {
  const tables = await db.many(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name`
  );
  const out = {};
  for (const t of tables) {
    const r = await db.one(`SELECT count(*)::int AS n FROM "${t.table_name}"`);
    out[t.table_name] = r ? r.n : 0;
  }
  return out;
}

(async () => {
  const args = process.argv.slice(2);
  const now = await counts();

  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(now, null, 1)}\n`);
    await db.pool.end();
    return;
  }

  const beforeAt = args.indexOf('--before');
  const before = beforeAt >= 0 && args[beforeAt + 1]
    ? JSON.parse(require('fs').readFileSync(args[beforeAt + 1], 'utf8'))
    : null;

  const names = [...new Set([...Object.keys(now), ...Object.keys(before || {})])].sort();
  const w = Math.max(...names.map((n) => n.length), 10);
  let lost = 0;
  let gained = 0;

  console.log(`${'table'.padEnd(w)}  ${before ? 'before'.padStart(9) : ''}${'rows'.padStart(10)}  `);
  console.log('-'.repeat(w + (before ? 23 : 13)));
  for (const n of names) {
    const a = before ? before[n] : null;
    const b = now[n];
    let note = '';
    if (before) {
      if (a === undefined) note = '  new table';
      else if (b === undefined) { note = '  ← TABLE GONE'; lost += 1; }
      else if (b < a) { note = `  ← LOST ${a - b}`; lost += 1; }
      else if (b > a) { note = `  +${b - a}`; gained += 1; }
    }
    console.log(`${n.padEnd(w)}  ${before ? String(a ?? '—').padStart(9) : ''}`
      + `${String(b ?? '—').padStart(10)}${note}`);
  }

  if (before) {
    console.log('-'.repeat(w + 23));
    if (lost) {
      console.log(`\n${lost} table(s) lost rows. Stop and say so — the migrations are`);
      console.log('meant to be additive, so this should not happen.');
    } else {
      console.log(`\nNo table lost a row.${gained ? ` ${gained} gained some.` : ''}`);
    }
  }

  await db.pool.end();
  process.exit(before && lost ? 1 : 0);
})().catch((e) => { console.error(e.message); process.exit(1); });
