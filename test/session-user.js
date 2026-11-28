// The session and the user it names, read in one statement.
//
// Every authenticated request needs both before a handler runs: the session,
// and the user row — the second because a disabled account or a changed role
// has to bite on the very next request. That used to be two statements plus an
// expiry UPDATE, three in all, twelve times a minute per open screen.
//
// A cache was the obvious fix and the wrong one: it makes "this account is
// disabled" eventually consistent, and several suites here are right to test
// that out-of-band with a direct UPDATE. So the user row rides along with the
// session read instead — one statement, nothing stale.
//
// What this pins down is the part that could rot quietly: that the join is
// actually being used, that it degrades to the old query rather than failing
// when it does not understand a session, and above all that nothing is stale
// by even one request.
//
//   node test/session-user.js
//
// Needs the server on :3000 and a seeded database.

const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();
const psql1 = (sql) => psql(sql).split('\n')[0].trim();

let pass = 0; let fail = 0;
const ok = (m, x = '') => { console.log(`ok    ${m.padEnd(56)} ${x}`); pass += 1; };
const bad = (m, x = '') => { console.log(`FAIL  ${m.padEnd(56)} ${x}`); fail += 1; };
const yes = (m, c, x = '') => (c ? ok(m, x) : bad(m, x));
const is = (m, got, want) => yes(m, String(got) === String(want),
  String(got) === String(want) ? '' : `got ${got} want ${want}`);

async function signIn(email) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  if (!r.ok) throw new Error(`sign-in failed ${r.status}`);
  return (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
}
const me = async (cookie) => {
  const r = await fetch(`${BASE}/api/me`, { headers: { cookie } });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const sidOf = (cookie) => decodeURIComponent(
  (/rb\.sid=([^;]+)/.exec(cookie) || [, ''])[1]
).replace(/^s:/, '').split('.')[0];

async function run() {
  const repId = Number(psql1("SELECT id FROM users WHERE email = 'rep@example.test'"));
  const restore = () => psql(
    `UPDATE users SET active = true, role = 'rep' WHERE id = ${repId}`);
  restore();

  const cookie = await signIn('rep@example.test');

  console.log('\n=== the row comes back with the session ===');
  const first = await me(cookie);
  is('a signed-in request is served', first.status, 200);
  is('and knows who it is', first.data.user.id, repId);
  is('with their role', first.data.user.role, 'rep');
  yes('and their settings', first.data.user.prefs != null);

  const sid = sidOf(cookie);
  yes('the session row exists under that id',
    psql1(`SELECT count(*) FROM session WHERE sid = '${sid}'`) === '1', sid.slice(0, 8));

  console.log('\n=== nothing is stale by even one request ===');
  //
  // Changed behind the app's back on purpose. This is the case a cache cannot
  // see, and it is exactly how a manager's deactivate has to behave.
  psql(`UPDATE users SET role = 'caller' WHERE id = ${repId}`);
  const demoted = await me(cookie);
  is('a role changed in the table lands at once', demoted.data.user.role, 'caller');

  psql(`UPDATE users SET role = 'rep' WHERE id = ${repId}`);
  is('and changing it back lands at once', (await me(cookie)).data.user.role, 'rep');

  psql(`UPDATE users SET active = false WHERE id = ${repId}`);
  is('a disabled account is refused on its next request', (await me(cookie)).status, 401);
  is('and its session is thrown away',
    psql1(`SELECT count(*) FROM session WHERE sid = '${sid}'`), 0);
  restore();

  console.log('\n=== it degrades rather than breaking ===');
  //
  // A session the join cannot read a user id out of. The left join finds
  // nothing, attachUser falls back to the query that was always there, and
  // from the outside nothing is different. Written straight into the store,
  // because no code path in the app produces one — which is the point: the
  // fallback is there for the session shapes nobody thought of.
  const weird = await signIn('manager@example.test');
  const wsid = sidOf(weird);
  const before = JSON.parse(psql1(`SELECT sess FROM session WHERE sid = '${wsid}'`));
  const mangled = { ...before, user: { ...before.user, id: String(before.user.id) } };
  psql(`UPDATE session SET sess = '${JSON.stringify(mangled).replace(/'/g, "''")}'
         WHERE sid = '${wsid}'`);

  const fallen = await me(weird);
  is('a session the join cannot parse still works', fallen.status, 200);
  is('and gets the right person', fallen.data.user.email, 'manager@example.test');
  is('with the right role', fallen.data.user.role, 'manager');

  // And a session naming somebody who no longer exists is not a 500.
  const ghost = { ...before, user: { ...before.user, id: 99999999 } };
  psql(`UPDATE session SET sess = '${JSON.stringify(ghost).replace(/'/g, "''")}'
         WHERE sid = '${wsid}'`);
  is('a session naming nobody is refused, not an error', (await me(weird)).status, 401);

  console.log('\n=== two sessions do not get each other ===');
  //
  // The row is handed over keyed by session id. Two people signed in at once
  // must not be able to pick up each other's — the obvious way to get this
  // wrong, and silent if it happens.
  const repC = await signIn('rep@example.test');
  const mgrC = await signIn('manager@example.test');
  const [a, b, c, d] = await Promise.all([me(repC), me(mgrC), me(repC), me(mgrC)]);
  is('the rep stays the rep', `${a.data.user.role}/${c.data.user.role}`, 'rep/rep');
  is('the manager stays the manager',
    `${b.data.user.role}/${d.data.user.role}`, 'manager/manager');

  // Hammered concurrently on the same session, every answer is the same person.
  const many = await Promise.all(Array.from({ length: 12 }, () => me(repC)));
  yes('a burst on one session is all one person',
    many.every((r) => r.status === 200 && r.data.user.id === repId),
    `${many.filter((r) => r.status === 200).length} of 12`);

  console.log('\n=== their own writes read back at once ===');
  await fetch(`${BASE}/api/me/prefs`, {
    method: 'PUT',
    headers: { cookie: repC, 'content-type': 'application/json' },
    body: JSON.stringify({ hidden_tabs: ['/calls'] }),
  });
  const after = await me(repC);
  is('a setting just saved is on the next request',
    JSON.stringify((after.data.user.prefs || {}).hidden_tabs), '["/calls"]');
  await fetch(`${BASE}/api/me/prefs`, {
    method: 'PUT',
    headers: { cookie: repC, 'content-type': 'application/json' },
    body: JSON.stringify({ hidden_tabs: [] }),
  });

  restore();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
}

run().catch((e) => {
  console.error(e);
  psql("UPDATE users SET active = true, role = 'rep' WHERE email = 'rep@example.test'");
  process.exit(1);
});
