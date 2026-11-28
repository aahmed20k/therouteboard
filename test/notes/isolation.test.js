// Does the notes add-on still live where it says it does?
//
// Same job as the points version: REMOVAL.md is a document, and a document
// nobody executes goes quietly out of date. A dumb text search, because a
// clever one that understood `require` would miss a string, a class name or
// a column — which is exactly how a feature leaks out of its folder.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const OWN = ['src/notes/', 'public/js/notes.js', 'public/css/notes.css',
  'test/notes/', 'migrations/003_notes.sql', 'scripts/notes-drop.sql'];
const ALLOWED = {
  'src/server.js': 'the one mount line',
  'README.md': 'the "Marking up the app" section',
  'test/run-all.sh': 'runs the notes suites',
  'docs/design/CHANGES.md': 'history, which is allowed to remember',
};
const SKIP = new Set(['node_modules', '.git', 'coverage', 'tmp']);

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (SKIP.has(name) || name.startsWith('.') || name.startsWith('shots')) continue;
    const full = path.join(dir, name);
    const rel = path.relative(ROOT, full).split(path.sep).join('/');
    if (fs.statSync(full).isDirectory()) walk(full, out);
    else if (/\.(js|sql|html|css|md|sh)$/.test(name)) out.push(rel);
  }
  return out;
}
const isOwn = (rel) => OWN.some((p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p));

let pass = 0; let fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; } else { fail += 1; console.log(`FAIL\t${name}\t${detail || ''}`); }
};

const leaks = [];
for (const rel of walk(ROOT)) {
  if (isOwn(rel) || ALLOWED[rel]) continue;
  const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  if (/\bnte_|NOTES_ENABLED|notes\.js|notes\.css|src\/notes/i.test(text)) leaks.push(rel);
}
ok('nothing outside the feature names it', leaks.length === 0, leaks.join(', '));

const mig = fs.readFileSync(path.join(ROOT, 'migrations', '003_notes.sql'), 'utf8');
ok('adds no column to a core table', !/ALTER\s+TABLE\s+(?!nte_)\w+\s+ADD\s+COLUMN/i.test(mig));
ok('creates no trigger', !/CREATE\s+TRIGGER/i.test(mig));
ok('every table it creates is prefixed',
  (mig.match(/CREATE TABLE IF NOT EXISTS (\w+)/gi) || []).every((m) => /nte_/i.test(m)));

const srv = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');
ok('src/server.js requires it exactly once',
  (srv.match(/require\(['"]\.\/notes['"]\)/g) || []).length === 1);
const others = walk(path.join(ROOT, 'src')).filter((f) => !f.startsWith('src/notes/')
  && f !== 'src/server.js'
  && /require\(['"][./]*notes/i.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
ok('no other core file requires it', others.length === 0, others.join(', '));

const drop = fs.readFileSync(path.join(ROOT, 'scripts', 'notes-drop.sql'), 'utf8');
for (const t of (mig.match(/CREATE TABLE IF NOT EXISTS (nte_\w+)/gi) || [])
  .map((m) => m.split(/\s+/).pop())) {
  ok(`notes-drop.sql drops ${t}`, new RegExp(`DROP TABLE IF EXISTS ${t}\\b`, 'i').test(drop));
}

const removal = fs.readFileSync(path.join(ROOT, 'src', 'notes', 'REMOVAL.md'), 'utf8');
for (const f of Object.keys(ALLOWED)) {
  if (f === 'docs/design/CHANGES.md') continue;
  ok(`REMOVAL.md mentions ${f}`, removal.includes(f));
}

console.log(`\npassed ${pass}   failed ${fail}`);
process.exitCode = fail ? 1 : 0;
