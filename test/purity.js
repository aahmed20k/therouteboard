// The two modules that are supposed to be pure, and the chain behind them.
//
// callqueue.js and visitrules.js decide who gets called and in what order a
// route runs. Both have to be pure — no database, no clock — because that is
// what makes them testable and what stops the answer depending on the minute
// it was asked. A rule nobody checks is a rule that quietly stops being true,
// and this one is currently true only by luck.
//
// visitrules.js requires scoring.js, and scoring.js reads the clock in
// daysSince(). Today that does not matter, because visitrules only reaches
// scoring's geometry — driveMinutes, driveMinutesExact, orderRoute — and none
// of those can get to daysSince. The day somebody reaches for daysSince, or
// adds a clock read to orderRoute, visitrules stops being pure and nothing
// else in the suite would notice: the result would still look right, it would
// just depend on the date, and it would fail at a boundary in the field
// rather than here.
//
// So the import graph is walked rather than the file skimmed.
//
// The points ledger rule is checked by the add-on's own tests, not here. An
// add-on that can be removed cleanly cannot be named by core, and the removal
// rehearsal catches it the moment it is.
//
//   node test/purity.js

const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(58)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(58)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));

const SRC = path.join(__dirname, '..', 'src');
const read = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');

// Comments talk about clocks and databases constantly; code is what counts.
const strip = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/[^\n]*$/gm, '');

const CLOCK = /\bDate\.now\s*\(|new Date\s*\(\s*\)/;
const DB = /require\(['"]\.\/db['"]\)|\bdb\.(one|many|query|none|tx)\s*\(/;

// ---- the two modules themselves -------------------------------------------
for (const f of ['callqueue.js', 'visitrules.js']) {
  const body = strip(read(f));
  yes(`${f} does not read the clock`, !CLOCK.test(body),
    (body.match(CLOCK) || [''])[0]);
  yes(`${f} does not touch the database`, !DB.test(body),
    (body.match(DB) || [''])[0]);
}

// callqueue reads the account's time zone, which is a zone NAME used to
// format a date it was handed. That is configuration, not a clock: same
// input, same output, whatever time it is. Worth stating so nobody "fixes" it
// into a clock.
yes('callqueue uses the time zone only to name a zone',
  /timeZone:\s*zone\.get\(\)/.test(read('callqueue.js'))
  && !CLOCK.test(strip(read('callqueue.js')))
  && !CLOCK.test(strip(read('zone.js'))) && !DB.test(strip(read('zone.js'))));

// ---- and everything they can reach ----------------------------------------
//
// Walks the local require graph from each module, then inside each file
// resolves which exported functions are actually reachable from the ones the
// entry module calls. A clock three files away that nothing can reach is not
// a problem; a clock one call away is.
function localRequires(body) {
  return [...body.matchAll(/require\(['"]\.\/([\w-]+)['"]\)/g)].map((m) => `${m[1]}.js`);
}

function bodiesOf(src) {
  const out = {};
  for (const m of src.matchAll(/^(?:async\s+)?function\s+(\w+)\s*\([^)]*\)\s*\{/gm)) {
    let i = m.index + m[0].length, depth = 1;
    while (i < src.length && depth) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') depth -= 1;
      i += 1;
    }
    out[m[1]] = src.slice(m.index + m[0].length, i);
  }
  return out;
}

function reaches(fns, from, hit, seen = new Set()) {
  if (seen.has(from) || !fns[from]) return false;
  seen.add(from);
  const body = fns[from];
  if (hit.test(body)) return true;
  return Object.keys(fns).some((name) =>
    name !== from
    && new RegExp(`\\b${name}\\s*\\(`).test(body)
    && reaches(fns, name, hit, seen));
}

for (const entry of ['callqueue.js', 'visitrules.js']) {
  const entryBody = strip(read(entry));
  const deps = localRequires(entryBody);
  const reached = [];

  for (const dep of deps) {
    const depName = dep.replace('.js', '');
    const depBody = strip(read(dep));
    const fns = bodiesOf(depBody);
    // which of the dependency's functions does the entry module call?
    const called = [...entryBody.matchAll(
      new RegExp(`${depName}\\.(\\w+)\\s*\\(`, 'g'),
    )].map((m) => m[1]);
    for (const fn of new Set(called)) {
      if (reaches(fns, fn, CLOCK)) reached.push(`${dep}:${fn} -> clock`);
      if (reaches(fns, fn, DB)) reached.push(`${dep}:${fn} -> db`);
    }
  }

  yes(`nothing ${entry} calls can reach a clock or the database`,
    reached.length === 0,
    reached.length ? reached.join(', ') : `${deps.length} module(s) checked`);
}

console.log(`\npassed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
