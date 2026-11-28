#!/usr/bin/env node
//
// A database the test suite can run against, from nothing, on any machine.
//
//   npm run seed
//
// This builds a synthetic workbook of the same shape (test/fixtures-big.js),
// imports it, and creates the accounts the suites sign in as. It is safe to
// run repeatedly: existing accounts are left alone, and the import is the
// same one the app itself uses.
//
// It goes through HTTP rather than the CLI importer, so the server has to be
// running. That is not laziness: the CLI importer writes practices and
// prescribers but not the therapy rows, which only the commit route builds,
// and a database seeded without them has every therapy filter pointing at
// nothing.
//
// It does NOT drop anything. scripts/clean-reset.sh is the one that starts
// from empty, and you want it before a full suite run — one of the suites
// exercises the admin "reset data" feature and genuinely wipes the sites, so
// a second run against the same database starts from nothing and fails in
// confusing ways.
//
// Env:
//   DATABASE_URL   where to seed              (default: .env)
//   RB_FIXTURE     workbook to import         (default: test/fixtures/big.xlsx)
//   RB_PASSWORD    password for the accounts  (default: localtestpassword1)

require('dotenv').config();

const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');

const db = require('../src/db');
const fixtures = require('../test/fixtures-big');

const FIXTURE = process.env.RB_FIXTURE || fixtures.DEFAULT_OUT;
const PASSWORD = process.env.RB_PASSWORD || 'localtestpassword1';
const BASE = process.env.RB_BASE || 'http://localhost:3000';

// The five the suites sign in as, plus a second rep. leaver@ exists because
// more than one suite needs somebody to deactivate without breaking the rep
// every other suite depends on.
const PEOPLE = [
  ['manager@example.test', 'Dana Manager', 'manager'],
  ['rep@example.test', 'Sam Rep', 'rep'],
  ['rep2@example.test', 'Robin Rep', 'rep'],
  ['owner@example.test', 'Olive Owner', 'owner'],
  ['intake@example.test', 'Ines Intake', 'intake'],
  ['caller@example.test', 'Nora Caller', 'caller'],
  ['leaver@example.test', 'Lee Leaver', 'rep'],
];

async function accounts() {
  const hash = bcrypt.hashSync(PASSWORD, 10);
  let made = 0;
  for (const [email, name, role] of PEOPLE) {
    const existing = await db.one('SELECT id FROM users WHERE email = $1', [email]);
    if (existing) continue;
    await db.query(
      `INSERT INTO users (email, name, role, password_hash, active)
       VALUES ($1, $2, $3, $4, TRUE)`,
      [email, name, role, hash]
    );
    made += 1;
  }
  return made;
}

async function run() {
  if (!fs.existsSync(FIXTURE)) {
    console.log(`building ${path.relative(process.cwd(), FIXTURE)}`);
    fixtures.write(FIXTURE);
  }

  const made = await accounts();
  console.log(`accounts: ${made} created, ${PEOPLE.length - made} already there`);

  let up;
  try {
    up = await fetch(`${BASE}/healthz`);
  } catch (e) {
    throw new Error(`the server is not answering at ${BASE}. Start it with `
      + '`npm start` in another terminal, then run this again.');
  }
  if (!up.ok) throw new Error(`${BASE}/healthz returned ${up.status}`);

  const auth = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'manager@example.test', password: PASSWORD }),
  });
  if (!auth.ok) throw new Error(`sign-in failed (${auth.status})`);
  const cookie = (auth.headers.getSetCookie?.() || [])
    .map((c) => c.split(';')[0]).join('; ');

  const form = new FormData();
  form.append('preserve_manual', 'true');
  form.append('file', new Blob([fs.readFileSync(FIXTURE)]), path.basename(FIXTURE));
  const res = await fetch(`${BASE}/api/import/commit`, {
    method: 'POST', headers: { cookie }, body: form,
  });
  if (!res.ok) throw new Error(`import failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const r = await res.json();
  console.log(`import: ${r.sitesCreated} sites created, ${r.providersCreated} prescribers, `
    + `${r.therapyRows} therapy rows`);

  const clustering = require('../src/clustering');
  const c = await clustering.rebuild({});
  console.log(`clusters: ${c.clusters} built, ${c.placed} practices placed`);

  const counts = await db.one(
    `SELECT (SELECT count(*) FROM sites) AS sites,
            (SELECT count(*) FROM providers) AS providers,
            (SELECT count(*) FROM users WHERE active) AS users`
  );
  console.log(`ready: ${counts.sites} sites, ${counts.providers} prescribers, `
    + `${counts.users} accounts`);
}

run()
  .catch((e) => { console.error('seed failed:', e.message); process.exitCode = 1; })
  .then(() => db.pool.end());
