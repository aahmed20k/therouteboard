// A caller books a time; it turns up on the exec's route as an hour they
// cannot move.
//
// This is the seam the whole app exists to close. A caller spends a morning
// on the phone and the best thing they produce is a named person at a named
// practice expecting a rep at a time. For a long while that landed on an
// Appointments tab and stopped there: the only way it reached a rep's day
// was a manager reading one screen and hand-editing another, and anything
// they missed did not happen.
//
// So: book it as the caller, build the day as the manager, and look at the
// rep's phone. Three users, one booking.
//
// It also pins the thing that makes this better than copying the time onto
// the stop when the route is built — a caller moving the appointment at
// nine in the morning changes what the rep reads at ten, with nobody
// rebuilding anything.
//
//   node test/booking-anchor.js

const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();
const psql1 = (sql) => psql(sql).split('\n')[0].trim();

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(54)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(54)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

async function session(email) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  if (!r.ok) throw new Error(`login ${email}: ${r.status}`);
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return async (method, url, body) => {
    const res = await fetch(BASE + url, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch (e) { json = null; }
    return { status: res.status, body: json };
  };
}

(async () => {
  const repId = psql1("select id from users where role='rep' and active order by id limit 1");
  const repEmail = psql1("select email from users where role='rep' and active order by id limit 1");
  const callerEmail = psql1("select email from users where role='caller' and active order by id limit 1");
  const mgrEmail = psql1("select email from users where role='manager' and active order by id limit 1");
  const today = psql1("select (now() at time zone 'America/New_York')::date::text");
  const site = psql1(`select id from sites where active and lat is not null order by id limit 1`);
  const siteName = psql1(`select name from sites where id = ${site}`);
  const zone = psql1(`select z.name from zones z join sites s on s.zone_id = z.id
                       where s.id = ${site}`);

  psql(`delete from calls where site_id = ${site};
        delete from plan_stops where plan_id in (select id from day_plans where user_id = ${repId});
        delete from day_plans where user_id = ${repId};`);

  const caller = await session(callerEmail);
  const mgr = await session(mgrEmail);
  const rep = await session(repEmail);

  // ---- the caller books an hour ------------------------------------------
  const booked = await caller('POST', '/api/calls', {
    site_id: Number(site),
    outcome: 'reached',
    spoke_with: 'Dana',
    contact_role: 'referral coordinator',
    appointment_at: `${today}T10:30:00`,
  });
  eqq('the caller books a time', booked.status, 201);
  const callId = psql1(`select id from calls where site_id = ${site}
                         and appointment_at is not null order by id desc limit 1`);
  yes('and it is on the call', !!callId, callId);

  // ---- the manager builds the day ----------------------------------------
  const built = await mgr('POST', '/api/plan', {
    zone, stops: 6, date: today, user_id: Number(repId),
  });
  yes('the manager builds the rep a day', built.status === 200 || built.status === 201, String(built.status));
  const onRoute = psql1(
    `select count(*) from plan_stops ps
       join day_plans p on p.id = ps.plan_id
      where p.user_id = ${repId} and p.plan_date = '${today}' and ps.site_id = ${site}`);
  eqq('the booked practice is on it, whatever the score said', onRoute, '1');

  // ---- the rep's own route -----------------------------------------------
  {
    const plan = await rep('GET', `/api/plan?date=${today}`);
    const stop = (plan.body.plan.stops || []).find((s) => String(s.id) === String(site));
    yes('the rep has the stop', !!stop, stop ? stop.name : 'missing');
    eqq('with the hour on it', stop.anchor_at, '10:30');
    yes('and who is expecting them',
      !!(stop.appointment && /Dana/.test(stop.appointment.with || '')),
      JSON.stringify(stop.appointment || null));
  }

  // ---- the caller moves it -----------------------------------------------
  //
  // Nobody rebuilds the route. The hour is read from the call each time the
  // day is loaded, which is the whole reason it is not copied onto the stop
  // when the route is built.
  {
    await caller('POST', '/api/calls', {
      site_id: Number(site),
      outcome: 'reached',
      spoke_with: 'Dana',
      appointment_at: `${today}T14:00:00`,
    });
    const plan = await rep('GET', `/api/plan?date=${today}`);
    const stop = (plan.body.plan.stops || []).find((s) => String(s.id) === String(site));
    eqq('a time moved this morning shows the new time', stop.anchor_at, '14:00');
  }

  // ---- an hour fixed on the stop itself ----------------------------------
  //
  // plan_stops.anchor_at is the other way a stop gets an hour — one set on
  // the day rather than agreed on the phone. A live booking still wins,
  // because it is the one somebody just changed.
  {
    const stopId = psql1(
      `select ps.id from plan_stops ps join day_plans p on p.id = ps.plan_id
        where p.user_id = ${repId} and p.plan_date = '${today}' and ps.site_id = ${site}`);
    psql(`update plan_stops set anchor_at = '08:15' where id = ${stopId}`);
    const plan = await rep('GET', `/api/plan?date=${today}`);
    const stop = (plan.body.plan.stops || []).find((s) => String(s.id) === String(site));
    eqq('the booking still wins over an hour set on the stop', stop.anchor_at, '14:00');

    psql(`update calls set appointment_at = null where id = ${callId}`);
    psql(`delete from calls where site_id = ${site} and appointment_at is not null`);
    const after = await rep('GET', `/api/plan?date=${today}`);
    const s2 = (after.body.plan.stops || []).find((s) => String(s.id) === String(site));
    eqq('and with the booking gone, the stop\'s own hour shows', s2.anchor_at, '08:15');
  }

  yes('all of it about one practice', !!siteName, siteName);

  // Same reason as above: a pending stop on a future day keeps that
  // practice off every other route built after it.
  psql(`delete from calls where site_id = ${site};
        delete from plan_stops where plan_id in
          (select id from day_plans where user_id = ${repId} and plan_date = '${today}');
        delete from day_plans where user_id = ${repId} and plan_date = '${today}';`);

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
