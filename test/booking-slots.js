// Booking a visit on a day a rep is already out.
//
// The caller's booking used to be a free datetime box. So a caller could
// promise a practice a visit on a Thursday when the nearest rep was eighty
// miles away, and nothing anywhere said so until the booking turned up on a
// manager's screen with no route under it — if anybody looked.
//
// And when the day WAS right, the booking still only existed as a row in the
// calls table: the rep's Tuesday did not have the practice on it until a
// manager pressed "put it on a route" on another screen, or the week was
// rebuilt. The practice was expecting somebody that nobody had been told
// about.
//
// What this checks:
//
//   The days offered are days a rep is genuinely in this practice's cluster,
//   including days built by hand, where the plan row names no cluster and
//   only the stops know where the rep is going.
//   An hour already promised to another practice is not offered twice.
//   Booking one of those hours puts the practice on that route, at that
//   hour, as an anchor.
//   A practice already on the route as a walk-in becomes an appointment
//   rather than being added twice.
//   A route somebody has already started is never rewritten.
//   A booking on a day with no route is still recorded, and still shows up
//   as a visit with no route under it.
//
//   node test/booking-slots.js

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

const made = { plans: [], calls: [] };
function cleanup() {
  for (const id of made.plans) {
    try {
      psql(`delete from plan_stops where plan_id = ${id}; delete from day_plans where id = ${id};`);
    } catch { /* best effort */ }
  }
  if (made.calls.length) {
    try { psql(`delete from calls where id in (${made.calls.join(',')})`); } catch { /* ditto */ }
  }
}

async function signIn(email) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  if (!r.ok) throw new Error(`login ${r.status}`);
  return r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

(async () => {
  const caller = psql("select email from users where role = 'caller' and active order by id limit 1");
  const rep = psql1("select id from users where role = 'rep' and active order by id limit 1");
  const today = psql1("select (now() at time zone 'America/New_York')::date");

  // A cluster with at least three practices that can be called and visited.
  const cluster = psql1(`select s.cluster_id from sites s
                          where s.active and s.lat is not null and s.cluster_id is not null
                            and not s.do_not_call and s.visit_policy <> 'no_reps'
                          group by s.cluster_id having count(*) >= 3
                          order by count(*) desc limit 1`);
  const inCluster = psql(`select id from sites
                           where active and cluster_id = ${cluster}
                             and not do_not_call and visit_policy <> 'no_reps'
                           order by id limit 3`).split('\n').map((x) => x.trim());
  const [onRoute, booking, walkIn] = inCluster;
  const day = psql1(`select (date '${today}' + 9)::date`);

  const cookie = await signIn(caller);
  const get = async (path) => {
    const r = await fetch(`${BASE}${path}`, { headers: { cookie } });
    return { status: r.status, body: await r.json() };
  };

  // ---- nothing scheduled, nothing offered -------------------------------
  let r = await get(`/api/sites/${booking}/nearby-days`);
  eqq('the lookup works', r.status, 200);
  const already = (r.body.days || []).length;

  // ---- a day built by hand: the plan row names no cluster ---------------
  //
  // This is the case the first version got wrong. The plan has no cluster_id,
  // so a lookup that only read that column found nothing and told the caller
  // there was no day to offer — while a rep was booked into the same car park.
  const plan = psql1(`insert into day_plans (user_id, plan_date, created_by)
                      values (${rep}, '${day}', ${rep}) returning id`);
  made.plans.push(plan);
  psql(`insert into plan_stops (plan_id, site_id, seq, status, anchor_at)
        values (${plan}, ${onRoute}, 1, 'pending', time '11:00'),
               (${plan}, ${walkIn}, 2, 'pending', null)`);
  eqq('the day names no cluster of its own',
    psql1(`select coalesce(cluster_id::text, 'null') from day_plans where id = ${plan}`), 'null');

  r = await get(`/api/sites/${booking}/nearby-days`);
  const days = r.body.days || [];
  yes('a hand-built day is still offered', days.length === already + 1,
    `${days.length} days`);
  const d = days.find((x) => x.date === day);
  yes('and it is named after the cluster the stops are in', !!d && !!d.cluster,
    d && d.cluster);
  eqq('with the rep who is driving it', d.rep_id, rep);

  // ---- an hour already promised is not offered twice --------------------
  yes('the hour already booked is not on offer', !d.slots.includes('11:00'),
    d.slots.slice(0, 4).join(' '));
  yes('and the hours either side still are',
    d.slots.includes('10:30') && d.slots.includes('11:30'));
  yes('it says which hour is taken', (d.taken || []).includes('11:00'));

  // ---- booking one puts the practice on that route ----------------------
  const post = async (body) => {
    const res = await fetch(`${BASE}/api/calls`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  let c = await post({
    site_id: Number(booking),
    outcome: 'reached',
    appointment_at: new Date(`${day}T14:00:00-05:00`).toISOString(),
  });
  eqq('the call is logged', c.status, 201);
  if (c.body.id) made.calls.push(c.body.id);
  yes('and the booking says it went onto a route', !!c.body.booked_onto_route,
    JSON.stringify(c.body.booked_onto_route || {}));

  const stop = psql1(`select coalesce(to_char(anchor_at, 'HH24:MI'), 'none')
                        from plan_stops where plan_id = ${plan} and site_id = ${booking}`);
  yes('the practice is on the route', stop !== '', stop);
  yes('at an hour, not as a walk-in', /^\d\d:\d\d$/.test(stop), stop);

  // ---- and the hour it took is no longer on offer -----------------------
  const third = inCluster.find((x) => x !== booking && x !== onRoute && x !== walkIn)
    || onRoute;
  r = await get(`/api/sites/${third}/nearby-days`);
  const d2 = (r.body.days || []).find((x) => x.date === day);
  yes('the hour just booked is off the list', d2 && !d2.slots.includes(stop), stop);

  // ---- a walk-in that gets a time becomes an appointment ----------------
  const stopsBefore = Number(psql1(`select count(*) from plan_stops where plan_id = ${plan}`));
  c = await post({
    site_id: Number(walkIn),
    outcome: 'reached',
    appointment_at: new Date(`${day}T15:30:00-05:00`).toISOString(),
  });
  if (c.body.id) made.calls.push(c.body.id);
  eqq('it is not added a second time',
    psql1(`select count(*) from plan_stops where plan_id = ${plan}`), String(stopsBefore));
  eqq('it just gains the hour',
    psql1(`select to_char(anchor_at, 'HH24:MI') from plan_stops
            where plan_id = ${plan} and site_id = ${walkIn}`), '15:30');
  yes('and the caller is told so', c.body.booked_onto_route
    && c.body.booked_onto_route.added === false);

  // ---- a day already under way is never rewritten -----------------------
  psql(`update plan_stops set status = 'done' where plan_id = ${plan} and site_id = ${onRoute}`);
  const fourth = psql1(`select id from sites
                         where active and cluster_id = ${cluster}
                           and not do_not_call and visit_policy <> 'no_reps'
                           and id not in (${inCluster.join(',')})
                         order by id limit 1`);
  if (fourth) {
    const was = Number(psql1(`select count(*) from plan_stops where plan_id = ${plan}`));
    c = await post({
      site_id: Number(fourth),
      outcome: 'reached',
      appointment_at: new Date(`${day}T09:30:00-05:00`).toISOString(),
    });
    if (c.body.id) made.calls.push(c.body.id);
    yes('a started day is left alone', !c.body.booked_onto_route);
    eqq('nothing was wedged into it',
      psql1(`select count(*) from plan_stops where plan_id = ${plan}`), String(was));
  }

  // ---- a booking with no route under it is still recorded ---------------
  const farOff = psql1(`select (date '${today}' + 25)::date`);
  c = await post({
    site_id: Number(booking),
    outcome: 'reached',
    appointment_at: new Date(`${farOff}T10:00:00-05:00`).toISOString(),
  });
  if (c.body.id) made.calls.push(c.body.id);
  eqq('a booking on a day with no route is still logged', c.status, 201);
  yes('and is not claimed to be on one', !c.body.booked_onto_route);

  cleanup();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { cleanup(); console.error(e); process.exit(1); });
