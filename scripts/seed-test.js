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

  await testLines(cookie);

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

// The suites are written against a clinician-flavoured set of product lines,
// because the synthetic list is a list of clinicians. A fresh install has the
// sample company's lines instead, so swap them here, through the app's own
// endpoints so the running server picks the change up. Safe to run twice.
async function testLines(cookie) {
  const T = require('../test/helpers/test-lines');
  const call = async (method, url, body) => {
    const r = await fetch(`${BASE}${url}`, {
      method, headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  const have = (await call('GET', '/api/therapies')).data || [];
  const want = new Set(T.LINES.map((l) => l.code));
  for (const l of have) {
    if (!want.has(l.code)) await call('DELETE', `/api/therapies/${encodeURIComponent(l.code)}`);
  }
  const codes = new Set(have.map((l) => l.code));
  for (const l of T.LINES) {
    const body = { code: l.code, name: l.name, label: l.label, abbr: l.abbr,
      aliases: l.aliases, markers: l.markers, sort_order: l.sort_order, active: true };
    if (codes.has(l.code)) await call('PUT', `/api/therapies/${l.code}`, body);
    else await call('POST', '/api/therapies', body);
  }
  const acct = (await call('GET', '/api/account')).data || {};
  await call('PUT', '/api/account/competitors', { ...(acct.competitors || {}), ...T.COMPETITORS });
  // The talk track's product sections, tagged for these lines.
  const track = (await call('GET', '/api/talk-track')).data;
  if (Array.isArray(track)) {
    const retag = { print: 'ig', furniture: 'abx', breakroom: 'tpn', cleaning: 'antiinf', safety: 'asthma' };
    const next = track.map((s) => (s && retag[s.therapy] ? { ...s, therapy: retag[s.therapy] } : s));
    await call('PUT', '/api/talk-track', next);
  }
  console.log(`product lines: ${T.LINES.length} test lines in place`);
}

run()
  .catch((e) => { console.error('seed failed:', e.message); process.exitCode = 1; })
  .then(() => db.pool.end());
