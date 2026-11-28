// Follow-ups.
//
// The feature is one list of what is outstanding. The thing that can break it
// is the thing it deliberately does not do: it stores no items, only owners,
// so every row has to appear and disappear purely because of what happened
// elsewhere in the app. Most of this suite is therefore about disappearance —
// a promise that is kept must leave the list by itself, because an item you
// have to tick off twice is how a list stops being trusted.
//
// The other half is who may see what. A caller's promises are not a rep's
// business, and a list that leaks across roles is worse than no list.
//
// Needs the server on :3000, Postgres on :5433 and the demo accounts.
//
//   node test/followups.js

require('dotenv').config();
const db = require('../src/db');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let PASS = 0, FAIL = 0;
const ok = (l, x = '') => (PASS++, console.log(`ok    ${l.padEnd(60)} ${x}`));
const bad = (l, x = '') => (FAIL++, console.log(`FAIL  ${l.padEnd(60)} ${x}`));
const is = (l, want, got) =>
  (String(want) === String(got) ? ok(l, got) : bad(l, `got "${got}" want "${want}"`));
const yes = (l, cond, x = '') => (cond ? ok(l, x) : bad(l, x));

let COOKIE = '';
async function req(method, url, body) {
  const opts = { method, headers: { cookie: COOKIE } };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + url, opts);
  const set = res.headers.get('set-cookie');
  if (set) COOKIE = set.split(';')[0];
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = { error: text }; } }
  return { status: res.status, data };
}
const get = (u) => req('GET', u);
const post = (u, b) => req('POST', u, b);

async function signIn(email) {
  COOKIE = '';
  const r = await post('/api/login', { email, password: PW });
  if (r.status !== 200) throw new Error(`could not sign in as ${email}: ${JSON.stringify(r.data)}`);
}

// Offsets from the BUSINESS date, not from UTC.
//
// Date.now() in UTC is already tomorrow from 7pm Eastern, so day(-3) was
// three days before tomorrow — two days before today — and the app, which
// counts in business days, said "2 days overdue" where this expected 3.
// Passed every morning, failed every evening. Set once at start-up from the
// same clock the server uses.
let BIZ_TODAY = null;
const day = (offset) => {
  const base = Date.parse(`${BIZ_TODAY}T12:00:00Z`) + offset * 86400000;
  return new Date(base).toISOString().slice(0, 10);
};
const find = (r, key) => (r.items || []).find((i) => i.item_key === key);

// Everything this suite makes, so it can take it all out again.
const MADE = { calls: [], visits: [], contacts: [], sites: [] };

(async () => {
  // The server's idea of today, before anything uses day().
  BIZ_TODAY = (await db.one(
    "SELECT to_char(now() AT TIME ZONE $1,'YYYY-MM-DD') AS d",
    [process.env.BUSINESS_TZ || 'America/New_York'])).d;

  // Two practices nobody else's data touches, so the counts below are ours.
  const picked = await db.many(
    `SELECT id, name FROM sites
      WHERE active AND NOT do_not_call AND visit_policy <> 'no_reps'
      ORDER BY id DESC LIMIT 2`,
  );
  if (picked.length < 2) throw new Error('need at least two active practices');
  const [A, B] = picked;
  MADE.sites = [A.id, B.id];

  // Clear anything a previous run or a hand-test left on these two.
  await db.query('DELETE FROM followup_owners WHERE site_id = ANY($1::int[])', [MADE.sites]);
  await db.query('DELETE FROM calls WHERE site_id = ANY($1::int[])', [MADE.sites]);
  await db.query('DELETE FROM visits WHERE site_id = ANY($1::int[])', [MADE.sites]);
  await db.query('DELETE FROM site_contacts WHERE site_id = ANY($1::int[])', [MADE.sites]);
  await db.query(
    'UPDATE sites SET intro_emailed_at = NULL, intro_emailed_by = NULL WHERE id = ANY($1::int[])',
    [MADE.sites],
  );

  const CALLER = await db.one("SELECT id FROM users WHERE role = 'caller' AND active ORDER BY id LIMIT 1");
  const REP = await db.one("SELECT id FROM users WHERE role = 'rep' AND active ORDER BY id LIMIT 1");

  await signIn('manager@example.test');

  // ----------------------------------------------- a promise to ring back ---
  console.log('=== a call back we promised ===');
  {
    const c = await db.one(
      `INSERT INTO calls (site_id, user_id, called_at, outcome, callback_on, next_action)
       VALUES ($1, $2, now() - interval '5 days', 'callback', $3, 'ask for the office manager')
       RETURNING id`,
      [A.id, CALLER.id, day(-3)],
    );
    MADE.calls.push(c.id);

    const r = (await get('/api/followups')).data;
    const it = find(r, `callback:${A.id}`);
    yes('a promised call back is on the list', !!it, it ? it.why : 'missing');
    if (it) {
      is('it is three days overdue', 3, it.overdue_days);
      is('the phones own it', 'caller', it.role);
      is('and it is nobody\'s yet', 'null', String(it.assigned_to));
      yes('the practice is named', it.name === A.name, it.name);
      yes('what was promised is spelled out', /ring back/i.test(it.why), it.why);
    }
  }

  // ------------------------------------------------- and a promise kept -----
  console.log();
  console.log('=== keeping the promise takes it off the list, by itself ===');
  {
    const c = await db.one(
      `INSERT INTO calls (site_id, user_id, called_at, outcome)
       VALUES ($1, $2, now(), 'reached') RETURNING id`,
      [A.id, CALLER.id],
    );
    MADE.calls.push(c.id);
    const r = (await get('/api/followups')).data;
    is('a later call clears it', 'undefined', String(find(r, `callback:${A.id}`)));
    // Nothing was ticked off: there is no row to tick. Prove it.
    const stored = await db.one(
      "SELECT count(*)::int n FROM followup_owners WHERE item_key = $1",
      [`callback:${A.id}`],
    );
    is('and no item row was ever stored for it', 0, stored.n);
  }

  // ----------------------------------------------- a revisit a rep set ------
  console.log();
  console.log('=== a revisit date a rep set at the door ===');
  {
    const v = await db.one(
      `INSERT INTO visits (site_id, user_id, checked_in_at, next_visit_due, next_action,
                           status, outcome)
       VALUES ($1, $2, now() - interval '20 days', $3, 'drop off the IG sheet',
               'complete', 'coordinator')
       RETURNING id`,
      [B.id, REP.id, day(-2)],
    );
    MADE.visits.push(v.id);
    const r = (await get('/api/followups')).data;
    const it = find(r, `revisit:${B.id}`);
    yes('it shows up', !!it, it ? it.why : 'missing');
    if (it) {
      is('two days late', 2, it.overdue_days);
      is('the field owns it', 'rep', it.role);
      yes('what the rep said is carried through',
        /IG sheet/.test(it.why), it.why);
    }
  }

  // ------------------------------------------------- an introduction --------
  console.log();
  console.log('=== an introduction nobody has sent ===');
  {
    let r = (await get('/api/followups')).data;
    is('a practice with no email address is not on the list',
      'undefined', String(find(r, `email:${B.id}`)));

    const sc = await db.one(
      `INSERT INTO site_contacts (site_id, name, role, email, created_by)
       VALUES ($1, 'Front desk', 'office', 'desk@example.test', $2) RETURNING id`,
      [B.id, CALLER.id],
    );
    MADE.contacts.push(sc.id);

    r = (await get('/api/followups')).data;
    yes('once there is an address, it is', !!find(r, `email:${B.id}`));

    const sent = await post(`/api/intro-email/${B.id}/sent`);
    is('marking it sent is accepted', 200, sent.status);
    r = (await get('/api/followups')).data;
    is('and it leaves the list', 'undefined', String(find(r, `email:${B.id}`)));
  }

  // ------------------------------------------------------- assignment -------
  console.log();
  console.log('=== putting a name against one ===');
  {
    const key = `revisit:${B.id}`;
    const a = await post('/api/followups/assign',
      { item_key: key, user_id: REP.id, note: 'take the new brochure' });
    is('the manager can assign it', 200, a.status);

    // Handed out, so it is off the manager's own list — the list answers
    // "what needs me", and this no longer does. Asking for them back shows
    // it with the name on it.
    let r = (await get('/api/followups')).data;
    yes('handing it out takes it off the manager\'s list', !find(r, key),
      `${r.items.length} items`);
    // At least this one. An exact number would depend on what every suite
    // before this one happened to leave assigned.
    yes('and they are told some are out there', Number(r.assigned) >= 1,
      `${r.assigned} assigned`);

    r = (await get('/api/followups?assigned=1')).data;
    let it = find(r, key);
    yes('asking for them brings it back', !!it);
    is('the name sticks', String(REP.id), String(it.assigned_to));
    yes('and so does the note', it.assign_note === 'take the new brochure', it.assign_note);

    // The rep sees it, and sees only it.
    await signIn('rep@example.test');
    r = (await get('/api/followups')).data;
    yes('the rep sees it on their own list', !!find(r, key));
    yes('and sees nothing that is not theirs',
      r.items.every((i) => String(i.assigned_to) === String(REP.id)),
      `${r.items.length} items`);

    // Asking for somebody else's list gets you your own, not theirs.
    const nosy = (await get(`/api/followups?user_id=${CALLER.id}`)).data;
    yes('asking for the caller\'s list still returns the rep\'s',
      nosy.items.every((i) => String(i.assigned_to) === String(REP.id)),
      `${nosy.items.length} items`);
    const assign = await post('/api/followups/assign', { item_key: key, user_id: CALLER.id });
    is('and a rep cannot hand work out', 403, assign.status);

    // Taking it back.
    await signIn('manager@example.test');
    const off = await post('/api/followups/assign', { item_key: key, user_id: null });
    is('the manager can take it back off', 200, off.status);
    // Nobody is not somebody: putting it back makes it a decision again, so
    // it returns to the manager's own list rather than staying hidden.
    r = (await get('/api/followups')).data;
    it = find(r, key);
    yes('putting it back returns it to the list', !!it, `${r.items.length} items`);
    is('and it is nobody\'s again', 'null', String(it && it.assigned_to));
  }

  // ------------------------------------------------------- the whole list ---
  console.log();
  console.log('=== the shape of the list ===');
  {
    const r = (await get('/api/followups')).data;
    is('the total matches the rows', r.items.length, r.total);
    is('the overdue count matches',
      r.items.filter((i) => i.overdue_days > 0).length, r.overdue);
    is('the unassigned count matches',
      r.items.filter((i) => i.assigned_to == null).length, r.unassigned);
    yes('no item appears twice',
      new Set(r.items.map((i) => i.item_key)).size === r.items.length,
      `${r.items.length} items`);
    yes('every item says which practice',
      r.items.every((i) => i.name), '');
    yes('every item explains itself',
      r.items.every((i) => i.why && i.why.length > 8), '');
    yes('every item links somewhere',
      r.items.every((i) => typeof i.link === 'string' && i.link.startsWith('/')), '');
    // Overdue first is the whole reason anybody reads it.
    let sorted = true;
    for (let i = 1; i < r.items.length; i++) {
      if (r.items[i].overdue_days > r.items[i - 1].overdue_days) sorted = false;
    }
    yes('the latest thing is at the top', sorted);
    // No patient details, ever.
    const blob = JSON.stringify(r).toLowerCase();
    yes('no patient fields anywhere in it',
      !/\b(dob|date_of_birth|mrn|patient_name|ssn|member_id)\b/.test(blob));
  }

  console.log();
  console.log('=== a bad item key is refused, not stored ===');
  {
    const r = await post('/api/followups/assign', { item_key: 'nonsense', user_id: null });
    is('a key in the wrong shape is a 400', 400, r.status);
    const r2 = await post('/api/followups/assign', { item_keys: [], user_id: null });
    is('and so is an empty list', 400, r2.status);
    const r3 = await post('/api/followups/assign',
      { item_key: `revisit:${B.id}`, user_id: 99999 });
    is('an unknown person is refused', 400, r3.status);
    const r4 = await post('/api/followups/assign',
      { item_key: `revisit:${B.id}`, user_id: null, due: 'soon' });
    is('and a due date that is not a date', 400, r4.status);
  }

  // --- put the database back the way it was found ---------------------------
  await db.query('DELETE FROM followup_owners WHERE site_id = ANY($1::int[])', [MADE.sites]);
  if (MADE.calls.length) await db.query('DELETE FROM calls WHERE id = ANY($1::int[])', [MADE.calls]);
  if (MADE.visits.length) await db.query('DELETE FROM visits WHERE id = ANY($1::int[])', [MADE.visits]);
  if (MADE.contacts.length) {
    await db.query('DELETE FROM site_contacts WHERE id = ANY($1::int[])', [MADE.contacts]);
  }
  await db.query(
    'UPDATE sites SET intro_emailed_at = NULL, intro_emailed_by = NULL WHERE id = ANY($1::int[])',
    [MADE.sites],
  );

  console.log();
  console.log(`passed ${PASS}   failed ${FAIL}`);
  await db.pool.end();
  process.exit(FAIL ? 1 : 0);
})().catch(async (e) => {
  console.error('FAIL  suite crashed:', e.message);
  try { await db.pool.end(); } catch { /* already gone */ }
  process.exit(1);
});
