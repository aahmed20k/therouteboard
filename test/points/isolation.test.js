// Does the points add-on still live where it says it does?
//
// REMOVAL.md lists every line outside the feature's own folders that this
// work added. A document like that is true on the day it is written and
// quietly wrong three commits later, so this test is the thing that keeps it
// honest: any file outside the allowed set that mentions points or pts_ is a
// failure, and the fix is either to move the code or to add the file here
// AND to REMOVAL.md.
//
// It is deliberately a dumb text search. A clever version that understood
// requires would miss a string, a CSS class or a column name, and those are
// exactly how a feature leaks out of its folder.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

// The feature's own territory. Anything under these may say what it likes.
const OWN = [
  'src/points/',
  'public/js/points.js',
  'public/css/points.css',
  'test/points/',
  'migrations/002_points.sql',
  'scripts/points-drop.sql',
  'scripts/seed-points-demo.sql',
];

// Files outside it that are allowed one mention, each for a reason written
// down in REMOVAL.md. Every entry here is a line somebody has to delete by
// hand when removing the feature, so the list is kept short on purpose.
const ALLOWED = {
  'src/server.js': 'the one mount line',
  'README.md': 'the "Points (optional)" section, which REMOVAL.md requires',
  'test/run-all.sh': 'runs the points suites',
  'docs/design/CHANGES.md': 'the history of the repo, which is allowed to remember',
  // A comment, not a dependency. attribution.js is where the rule against
  // per-person referral credit is written down, and this feature is the
  // deliberate exception to it — a reader who finds that rule has to be
  // able to find the exception, or the file reads as a straight
  // contradiction of what the app does. REMOVAL.md lists it as a comment to
  // put back.
  'src/attribution.js': 'a cross-reference in the comment that states the rule',
};

const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage', 'tmp', 'shots',
  'shots2', 'shots3', 'shots-points']);

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (SKIP_DIRS.has(name) || name.startsWith('.')) continue;
    const full = path.join(dir, name);
    const rel = path.relative(ROOT, full).split(path.sep).join('/');
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.(js|sql|html|css|md|sh|json)$/.test(name)) out.push(rel);
  }
  return out;
}

const isOwn = (rel) => OWN.some((p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p));

let pass = 0;
let fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; } else { fail += 1; console.log(`FAIL\t${name}\t${detail || ''}`); }
};

// 1. Nothing outside the feature mentions it, except the listed exceptions.
const MENTIONS = /\bpoints\b|\bpts_|RB\.ext|assets\.extra|POINTS_ENABLED/i;
const leaks = [];
for (const rel of walk(ROOT)) {
  if (isOwn(rel) || ALLOWED[rel]) continue;
  const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  // RB.ext and assets.extra are the generic hooks; a core file may use them
  // without naming this feature. What must not appear is the feature itself.
  if (/\bpts_|POINTS_ENABLED|points\.js|points\.css|src\/points/i.test(text)) {
    leaks.push(rel);
  }
}
ok('nothing outside the feature names it', leaks.length === 0,
  leaks.join(', '));

// 2. No core table gained a column, and nothing points INTO pts_ from core.
const migrations = walk(path.join(ROOT, 'migrations'))
  .filter((f) => !f.endsWith('002_points.sql'));
const strays = migrations.filter((f) => /pts_/i.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
ok('no other migration mentions pts_', strays.length === 0, strays.join(', '));

const mig = fs.readFileSync(path.join(ROOT, 'migrations', '002_points.sql'), 'utf8');
ok('the migration adds no column to a core table',
  !/ALTER\s+TABLE\s+(?!pts_)\w+\s+ADD/i.test(mig));
ok('the migration creates no trigger', !/CREATE\s+TRIGGER/i.test(mig));
ok('every table it creates is prefixed',
  (mig.match(/CREATE TABLE IF NOT EXISTS (\w+)/gi) || [])
    .every((m) => /pts_/i.test(m)));

// 3. The removal document names every exception this test allows, so the two
//    cannot drift apart.
const removal = fs.readFileSync(path.join(ROOT, 'src', 'points', 'REMOVAL.md'), 'utf8');
for (const [file, why] of Object.entries(ALLOWED)) {
  if (file === 'docs/design/CHANGES.md') continue;   // history, not a step
  ok(`REMOVAL.md mentions ${file}`, removal.includes(file), why);
}

// 4. Core requires nothing from the feature, with the single mount exception.
const serverSrc = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');
const mounts = (serverSrc.match(/require\(['"]\.\/points['"]\)/g) || []).length;
ok('src/server.js requires the feature exactly once', mounts === 1, `found ${mounts}`);

const coreFiles = walk(path.join(ROOT, 'src')).filter((f) => !f.startsWith('src/points/'));
const importers = coreFiles.filter((f) => f !== 'src/server.js'
  && /require\(['"][./]*points/i.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
ok('no other core file requires the feature', importers.length === 0, importers.join(', '));

// 5. The drop script removes every table the migration creates.
const drop = fs.readFileSync(path.join(ROOT, 'scripts', 'points-drop.sql'), 'utf8');
const made = (mig.match(/CREATE TABLE IF NOT EXISTS (pts_\w+)/gi) || [])
  .map((m) => m.split(/\s+/).pop());
for (const t of made) {
  ok(`points-drop.sql drops ${t}`, new RegExp(`DROP TABLE IF EXISTS ${t}\\b`, 'i').test(drop));
}

console.log(`\npassed ${pass}   failed ${fail}`);
process.exitCode = fail ? 1 : 0;
