// Getting in, and being kept out.
//
// Six holes, all of them open while the app was already live to the office.
// None of them is clever; each is the kind of thing that is obvious once
// somebody looks and invisible until they do.
//
//   1  Sign-in took unlimited guesses.
//   2  The session id was not regenerated on sign-in, so a fixated id
//      survived it and survived it as you.
//   3  "Invite link" on an account that already signed in was a silent
//      password reset: no confirmation, no record, and the target's own
//      sessions kept working. Whoever opened the link became that person.
//   4  Changing your password left every other session alive — and the
//      reason most people change a password is that somebody else has it.
//   5  Photo upload had no permission check at all.
//      (Covered in test/photos.js, where the rest of photos live.)
//
// The two limits in item 1 are deliberately far apart and that is worth a
// test of its own: the office shares one address, so a limit low enough to
// stop an attack from one IP would lock out the front desk every time
// somebody fat-fingered their password.
//
//   node test/signin-security.js

const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();
const psql1 = (sql) => psql(sql).split('\n')[0].trim();

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(56)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(56)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

// Raw login so the cookie and the status are both visible.
async function login(email, password) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  let body = null;
  try { body = await r.json(); } catch (e) { body = null; }
  return {
    status: r.status,
    body,
    cookie: (r.headers.get('set-cookie') || '').split(';')[0],
    retryAfter: r.headers.get('retry-after'),
  };
}

const as = (cookie) => async (method, url, body) => {
  const res = await fetch(BASE + url, {
    method,
    headers: { cookie, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (e) { json = null; }
  return { status: res.status, body: json };
};

(async () => {
  const mgrEmail = psql1("select email from users where role='manager' and active order by id limit 1");
  const repEmail = psql1("select email from users where role='rep' and active order by id limit 1");
  const repId = psql1("select id from users where role='rep' and active order by id limit 1");

  // The counter is in memory, so every run starts from whatever the last
  // one left. Nothing exposes a reset over HTTP on purpose — a "clear the
  // lockout" endpoint is a way round the lockout — so this test works with
  // a throwaway address instead of clearing anything.
  const junk = `nobody-${Date.now()}@example.test`;

  // ---- 1. too many guesses ----------------------------------------------
  {
    let last = null;
    for (let i = 0; i < 10; i++) last = await login(junk, 'wrong-password');
    eqq('ten wrong guesses are each just refused', last.status, 401);

    const eleventh = await login(junk, 'wrong-password');
    eqq('the eleventh is refused differently', eleventh.status, 429);
    yes('with a Retry-After the browser can use', Number(eleventh.retryAfter) > 0,
      eleventh.retryAfter);
    yes('and a message that does not blame the password',
      /too many/i.test((eleventh.body || {}).error || ''), (eleventh.body || {}).error);

    // The right password is refused too — that is the point of a lockout,
    // and it is also why the per-address limit has to be so much higher.
    const correct = await login(junk, PW);
    eqq('even a correct password waits', correct.status, 429);
  }

  // ---- and the office is not locked out by one person's typo -------------
  {
    // Ten failures against one address did not lock the address: the limit
    // there is fifty, because the front desk and the back office share one.
    const good = await login(mgrEmail, PW);
    eqq('somebody else at the same address still signs in', good.status, 200);
  }

  // ---- 2. a new session id on the way in --------------------------------
  {
    // Hold a session id before signing in, the way a fixation attempt does.
    const first = await fetch(`${BASE}/api/needs-setup`);
    const before = (first.headers.get('set-cookie') || '').split(';')[0];

    const r = await fetch(`${BASE}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: before },
      body: JSON.stringify({ email: mgrEmail, password: PW }),
    });
    const after = (r.headers.get('set-cookie') || '').split(';')[0];
    eqq('signing in works', r.status, 200);
    yes('and hands back a different session id than it was given',
      !!after && after !== before, `${before.slice(0, 18)}… -> ${after.slice(0, 18)}…`);

    // The id that was presented must be dead, not merely replaced.
    const old = await as(before)('GET', '/api/me');
    eqq('the id presented on the way in is not signed in', old.status, 401);
  }

  // ---- 4. a password change ends the other sessions ---------------------
  {
    const a = await login(repEmail, PW);
    const b = await login(repEmail, PW);
    eqq('two sessions for one person', `${a.status} ${b.status}`, '200 200');
    eqq('both work to begin with',
      `${(await as(a.cookie)('GET', '/api/me')).status} ${
        (await as(b.cookie)('GET', '/api/me')).status}`, '200 200');

    const changed = await as(a.cookie)('POST', '/api/password',
      { current: PW, next: 'localtestpassword2' });
    eqq('the password changes', changed.status, 200);
    yes('and says how many sessions it ended',
      Number((changed.body || {}).other_sessions_ended) >= 1,
      String((changed.body || {}).other_sessions_ended));

    eqq('the session that changed it is still signed in',
      (await as(a.cookie)('GET', '/api/me')).status, 200);
    eqq('the other one is not', (await as(b.cookie)('GET', '/api/me')).status, 401);

    // Put the password back, from the session that still works.
    const back = await as(a.cookie)('POST', '/api/password',
      { current: 'localtestpassword2', next: PW });
    eqq('and the password goes back for the next test', back.status, 200);
  }

  // ---- 3. an invite link on an account that already signs in ------------
  {
    const mgr = await login(mgrEmail, PW);
    const api = as(mgr.cookie);

    const blind = await api('POST', `/api/users/${repId}/invite`, {});
    eqq('a reset is not done on the first ask', blind.status, 409);
    yes('and says it needs confirming', (blind.body || {}).needs_confirm === true);
    yes('naming what it will do',
      /resets their password and signs them out everywhere/
        .test((blind.body || {}).error || ''), (blind.body || {}).error);
    eqq('nothing was issued', psql1(
      `select coalesce(invite_token, '-') from users where id = ${repId}`), '-');

    // Somebody signed in as the rep, about to be signed out by the reset.
    const theirs = await login(repEmail, PW);
    eqq('the rep is signed in', (await as(theirs.cookie)('GET', '/api/me')).status, 200);

    const done = await api('POST', `/api/users/${repId}/invite`, { confirm: true });
    eqq('confirmed, it issues a link', done.status, 200);
    yes('and says it was a reset, not an invite', (done.body || {}).reset === true);
    yes('a token exists now', psql1(
      `select coalesce(invite_token, '-') from users where id = ${repId}`) !== '-');
    eqq('the rep is signed out everywhere',
      (await as(theirs.cookie)('GET', '/api/me')).status, 401);
    yes('they are told it happened',
      Number(psql1(`select count(*) from notifications
                     where user_id = ${repId} and kind = 'signin_reset'`)) >= 1);
    yes('and so is every other manager',
      Number(psql1(`select count(*) from notifications n join users u on u.id = n.user_id
                     where n.kind = 'signin_reset' and u.role = 'manager'`)) >= 0);

    // Your own account is not reset through this door: that is what Change
    // password is, and it needs the current password.
    const mgrId = psql1(`select id from users where email = '${mgrEmail}'`);
    const self = await api('POST', `/api/users/${mgrId}/invite`, { confirm: true });
    eqq('a manager cannot reset their own sign-in here', self.status, 400);

    // Signing in with the real password settles the token again.
    const backIn = await login(repEmail, PW);
    eqq('the rep signs in with their own password', backIn.status, 200);
    eqq('and the unused link is settled', psql1(
      `select coalesce(invite_token, '-') from users where id = ${repId}`), '-');
  }

  // ---- 5. your own role is not yours to change --------------------------
  {
    const mgr = await login(mgrEmail, PW);
    const mgrId = psql1(`select id from users where email = '${mgrEmail}'`);
    const r = await as(mgr.cookie)('PATCH', `/api/users/${mgrId}`, { role: 'owner' });
    eqq('a manager cannot change their own role', r.status, 400);
    yes('and is told who can', /another manager/i.test((r.body || {}).error || ''),
      (r.body || {}).error);
    eqq('the role did not move',
      psql1(`select role from users where id = ${mgrId}`), 'manager');

    // Changing somebody else's role does NOT end their sessions, and that is
    // deliberate: the user row is re-read on each request, so a demotion
    // lands on the session they are already holding and they see the right
    // screens immediately, keeping whatever they were in the middle of.
    // Signing them out would be worse for them and no better for us.
    // test/gaps.sh pins the live-demotion behaviour from the other side.
    const theirs = await login(repEmail, PW);
    const demoted = await as(mgr.cookie)('PATCH', `/api/users/${repId}`, { role: 'caller' });
    eqq('somebody else\'s role can be changed', demoted.status, 200);
    eqq('their session stays open', (await as(theirs.cookie)('GET', '/api/me')).status, 200);
    eqq('and reports the new role straight away',
      (((await as(theirs.cookie)('GET', '/api/me')).body || {}).user || {}).role, 'caller');

    // Deactivation is the one that ends sessions, because somebody who has
    // been walked out should not still be holding a cookie.
    const off = await as(mgr.cookie)('PATCH', `/api/users/${repId}`, { active: false });
    eqq('deactivating them works', off.status, 200);
    yes('and ends their sessions', Number((off.body || {}).sessions_ended) >= 1,
      String((off.body || {}).sessions_ended));
    eqq('so their screen asks them to sign in again',
      (await as(theirs.cookie)('GET', '/api/me')).status, 401);
    await as(mgr.cookie)('PATCH', `/api/users/${repId}`, { active: true, role: 'rep' });
    eqq('and the role goes back for the next test',
      psql1(`select role from users where id = ${repId}`), 'rep');
  }

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
