// A visit somebody promised, that no route goes to.
//
// A booking and a route are different records. The caller promises a day on
// the phone; the manager builds the day afterwards. Booked on Assign read
// only day_plans, so a practice expecting somebody on Wednesday with nobody
// routed there showed as "0 planned days — nothing in this window". True of
// routes, and the exact opposite of what the manager needed to know.
//
// It was reported as "the calendar shows a rep has a return visit but it
// doesn't show in Booked under Assign". The calendar reads both tables and
// has marked these "nobody is routed there" for a while; this is the same
// fact reaching the screen whose job is to do something about it.
//
// The half that matters as much: it has to stop saying so the moment a route
// goes there, or it becomes another banner people learn to scroll past.
//
//   node test/booked-unrouted.js
//
// Needs the server on :3000 and a seeded database.

const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();
// psql prints its own status lines after a RETURNING, so a value is the first
// line and nothing else.
const psql1 = (sql) => psql(sql).split('\n')[0].trim();

let pass = 0; let fail = 0;
const ok = (m, x = '') => { console.log(`ok    ${m.padEnd(54)} ${x}`); pass += 1; };
const bad = (m, x = '') => { console.log(`FAIL  ${m.padEnd(54)} ${x}`); fail += 1; };
const yes = (m, c, x = '') => (c ? ok(m, x) : bad(m, x));
const is = (m, got, want) => yes(m, String(got) === String(want),
  String(got) === String(want) ? '' : `got ${got} want ${want}`);

let cookie = '';
async function login(email) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  if (!r.ok) throw new Error(`sign-in failed ${r.status}`);
  cookie = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
}
const get = async (p) => (await fetch(`${BASE}${p}`, { headers: { cookie } })).json();

// A day far enough out that nothing seeded is already on it.
const DAY = '2026-12-16';
const WIN = `from=2026-12-14&to=2026-12-20`;

function cleanup() {
  psql(`DELETE FROM calls WHERE note = 'booked-unrouted test';
        DELETE FROM plan_stops WHERE plan_id IN
          (SELECT id FROM day_plans WHERE plan_date = date '${DAY}');
        DELETE FROM day_plans WHERE plan_date = date '${DAY}';`);
}

async function run() {
  cleanup();
  await login('manager@example.test');

  const siteId = psql1('SELECT id FROM sites WHERE active ORDER BY id LIMIT 1');
  const repId = psql1("SELECT id FROM users WHERE active AND role = 'rep' ORDER BY id LIMIT 1");

  // ---- nothing booked, nothing to say ------------------------------------
  {
    const r = await get(`/api/schedule?${WIN}`);
    is('an empty window reports no loose bookings', r.totals.unrouted, 0);
  }

  // ---- a promise with no route behind it ---------------------------------
  psql(`INSERT INTO calls (site_id, user_id, outcome, appointment_at, note, created_at)
        VALUES (${siteId},
                (SELECT id FROM users WHERE role='caller' AND active LIMIT 1),
                'reached', timestamptz '${DAY} 15:00:00+00',
                'booked-unrouted test', now())`);
  {
    const r = await get(`/api/schedule?${WIN}`);
    is('a booking nobody is routed to is counted', r.totals.unrouted, 1);
    is('  and no route exists for it', r.totals.days, 0);
    const b = (r.unrouted || [])[0] || {};
    is('  on the day it was promised for', b.date, DAY);
    yes('  naming the practice', !!b.site, b.site);
    yes('  and who took the call', !!b.booked_by, b.booked_by);
    yes('  with the site id, so it can be opened', Number(b.site_id) === Number(siteId));
  }

  // ---- and it stops saying so once somebody is going ---------------------
  //
  // The half that decides whether this is worth having. A banner that stays
  // up after the thing is dealt with is one people learn to scroll past, and
  // then it is worth less than nothing.
  const planId = psql1(`INSERT INTO day_plans (user_id, plan_date)
    VALUES (${repId}, date '${DAY}') RETURNING id`);
  psql(`INSERT INTO plan_stops (plan_id, site_id, seq, status)
        VALUES (${planId}, ${siteId}, 1, 'pending')`);
  {
    const r = await get(`/api/schedule?${WIN}`);
    is('routing somebody there clears it', r.totals.unrouted, 0);
    is('  and it shows as a planned day instead', r.totals.days, 1);
  }

  // ---- a route to a different practice is not the same thing -------------
  psql(`DELETE FROM plan_stops WHERE plan_id = ${planId}`);
  const other = psql1(`SELECT id FROM sites WHERE active AND id <> ${siteId}
                      ORDER BY id LIMIT 1`);
  psql(`INSERT INTO plan_stops (plan_id, site_id, seq, status)
        VALUES (${planId}, ${other}, 1, 'pending')`);
  {
    const r = await get(`/api/schedule?${WIN}`);
    is('a route that day to somewhere else does not count', r.totals.unrouted, 1);
  }

  // ---- filtered to one rep, it says nothing ------------------------------
  //
  // "Nobody is routed there" is a statement about the whole board. Asked
  // about one rep it would read as an accusation of that rep, which is not
  // what it means.
  {
    const r = await get(`/api/schedule?${WIN}&user_id=${repId}`);
    is('asked about one rep, it is left out', r.totals.unrouted, 0);
  }

  cleanup();
}

run()
  .catch((e) => { bad('threw', e.message); try { cleanup(); } catch (x) { /* best effort */ } })
  .then(() => {
    console.log(`\npassed ${pass}   failed ${fail}`);
    process.exitCode = fail ? 1 : 0;
  });
