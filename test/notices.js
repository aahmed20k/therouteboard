// The five notices nobody was getting.
//
// The brief asks for six kinds of push notification. Four were already
// there — a route assigned, stops added, a day changed, a booking with no
// route under it. These are the rest, and one of them is not the one that
// was asked for.
//
//   Tomorrow's route, at five. The one notice a rep actually wants: a booked
//   visit at half nine forty minutes away is a different alarm clock from
//   five walk-ins round the corner, and finding that out at eight the next
//   morning is finding it out too late.
//
//   A caller booked a visit onto somebody's day. The rep did not agree to it
//   and was not in the room; now that bookings land on routes by themselves,
//   a practice can appear on tomorrow with an hour attached.
//
//   A follow-up handed to you by name. The whole point of handing it over is
//   that a different person is doing it, which does not work if that person
//   is never told.
//
//   A call back whose hour has come.
//
//   And a day that ended with stops nobody answered for. The brief asks for
//   "a rep skipping a stop with no reason", which cannot happen: skipping
//   asks for a reason and refuses without one. What does happen is a stop
//   left pending when the day is over — nobody went, nothing was said, and
//   it carries over in silence.
//
//   node test/notices.js

require('dotenv').config();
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
  try {
    psql(`delete from notifications where kind in
            ('tomorrow','booked','handed','callback','undone')`);
    psql("delete from settings where key in ('day_before_routes','undone_checked')");
  } catch { /* ditto */ }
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

const notices = (userId, kind) => Number(psql1(
  `select count(*) from notifications where user_id = ${userId} and kind = '${kind}'`
));
const lastBody = (userId, kind) => psql1(
  `select title || ' // ' || coalesce(body,'') from notifications
    where user_id = ${userId} and kind = '${kind}'
    order by id desc limit 1`
);

(async () => {
  cleanup();
  const notify = require('../src/notify');
  const dayBefore = require('../src/daybefore');
  const callbacks = require('../src/callbacks');
  const db = require('../src/db');

  const mgrEmail = psql("select email from users where role = 'manager' order by id limit 1");
  const mgr = psql1(`select id from users where email = '${mgrEmail}'`);
  const callerEmail = psql("select email from users where role = 'caller' and active order by id limit 1");
  const caller = psql1(`select id from users where email = '${callerEmail}'`);
  const rep = psql1("select id from users where role = 'rep' and active order by id limit 1");
  const today = psql1("select (now() at time zone 'America/New_York')::date");
  const tomorrow = psql1(`select (date '${today}' + 1)::date`);
  const yesterday = psql1(`select (date '${today}' - 1)::date`);

  const cluster = psql1(`select s.cluster_id from sites s
                          where s.active and s.lat is not null and s.cluster_id is not null
                            and not s.do_not_call and s.visit_policy <> 'no_reps'
                          group by s.cluster_id having count(*) >= 3
                          order by count(*) desc limit 1`);
  const inCluster = psql(`select id from sites
                           where active and cluster_id = ${cluster}
                             and not do_not_call and visit_policy <> 'no_reps'
                           order by id limit 3`).split('\n').map((x) => x.trim());

  // ---- 1. tomorrow's route, at five --------------------------------------
  const plan = psql1(`insert into day_plans (user_id, plan_date, cluster_id, created_by)
                      values (${rep}, '${tomorrow}', ${cluster}, ${rep}) returning id`);
  made.plans.push(plan);
  psql(`insert into plan_stops (plan_id, site_id, seq, status, anchor_at)
        values (${plan}, ${inCluster[0]}, 1, 'pending', time '09:30'),
               (${plan}, ${inCluster[1]}, 2, 'pending', null)`);

  let r = await dayBefore.routes({ notify, force: true });
  eqq('the rep is told about tomorrow', r.sent, 1);
  eqq('and gets one notice', notices(rep, 'tomorrow'), 1);
  const told = lastBody(rep, 'tomorrow');
  yes('which says how many stops', /2 stops/.test(told), told);
  yes('and that one is booked', /1 booked/.test(told));
  yes('and when the first one is', /09:30/.test(told));

  // Twice in one day is once. A nightly job that double-fires because
  // somebody restarted the server should not double-buzz anybody.
  r = await dayBefore.routes({ notify });
  eqq('a second run that day sends nothing', notices(rep, 'tomorrow'), 1);

  // Nobody with no route hears anything. A nightly "you have nothing
  // tomorrow" is a notification people switch off, taking the rest with it.
  const otherRep = psql1(`select id from users where role = 'rep' and active
                           and id <> ${rep} order by id limit 1`);
  if (otherRep) {
    eqq('a rep with no route is not told anything', notices(otherRep, 'tomorrow'), 0);
  }

  // ---- 2. a caller books onto somebody's day -----------------------------
  const cookie = await signIn(callerEmail);
  const booked = await fetch(`${BASE}/api/calls`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      site_id: Number(inCluster[2]),
      outcome: 'reached',
      appointment_at: new Date(`${tomorrow}T14:00:00-05:00`).toISOString(),
    }),
  });
  const bbody = await booked.json();
  if (bbody.id) made.calls.push(bbody.id);
  eqq('the booking lands on the route', !!bbody.booked_onto_route, true);
  eqq('and the rep is told', notices(rep, 'booked'), 1);
  const bookedSays = lastBody(rep, 'booked');
  yes('with the hour in the title', /14:00/.test(bookedSays), bookedSays);

  // ---- 3. a follow-up handed over ----------------------------------------
  const mgrCookie = await signIn(mgrEmail);
  const fu = await (await fetch(`${BASE}/api/followups`, { headers: { cookie: mgrCookie } })).json();
  const item = (fu.items || []).find((x) => x.item_key);
  if (item) {
    const before = notices(rep, 'handed');
    await fetch(`${BASE}/api/followups/assign`, {
      method: 'POST',
      headers: { cookie: mgrCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ item_keys: [item.item_key], user_id: Number(rep) }),
    });
    eqq('the person handed a follow-up is told', notices(rep, 'handed'), before + 1);
    yes('and it says what for', /\S/.test(lastBody(rep, 'handed')));
  } else {
    ok('no follow-up to hand over in this database', 'skipped');
    ok('(and so nothing to check about the notice)', 'skipped');
  }

  // ---- 4. a call back whose hour has come --------------------------------
  const cbCall = psql1(
    `insert into calls (site_id, user_id, called_at, outcome, callback_at)
     values (${inCluster[0]}, ${caller}, now() - interval '2 hours', 'callback',
             now() - interval '20 minutes')
     returning id`
  );
  made.calls.push(cbCall);
  // The sweep sends one call-back notice per caller per hour, whoever
  // caused the last one. The whole suite runs inside that hour, so any
  // earlier test that buzzed this caller silently suppresses the send and
  // this assertion fails a long way from the cause. Clear the precondition
  // rather than inherit it.
  psql(`delete from notifications
         where user_id = ${caller} and kind = 'callback'
           and created_at > now() - interval '1 hour'`);
  let c = await callbacks.sweep({ notify, force: true });
  eqq('the caller is told a call back is due', c.sent, 1);
  const cbSays = lastBody(caller, 'callback');
  yes('and it names the practice', /Call .+ back/.test(cbSays), cbSays);

  // Not again within the hour. A caller with one unanswered call back should
  // not be buzzed every quarter of an hour until they ring.
  c = await callbacks.sweep({ notify, force: true });
  eqq('and not again straight away', notices(caller, 'callback'), 1);

  // A call back already rung is not due. The later call is the answer.
  psql(`delete from notifications where user_id = ${caller} and kind = 'callback'`);
  made.calls.push(psql1(
    `insert into calls (site_id, user_id, called_at, outcome)
     values (${inCluster[0]}, ${caller}, now() - interval '5 minutes', 'reached')
     returning id`
  ));
  c = await callbacks.sweep({ notify, force: true });
  eqq('a call back already rung is not due', c.sent, 0);

  // ---- 5. a day that ended with stops nobody answered for ----------------
  //
  // Not "skipped with no reason": skipping asks for a reason and refuses
  // without one, so that can never happen. This is the thing that does.
  const old = psql1(`insert into day_plans (user_id, plan_date, cluster_id, created_by)
                     values (${rep}, '${yesterday}', ${cluster}, ${rep}) returning id`);
  made.plans.push(old);
  psql(`insert into plan_stops (plan_id, site_id, seq, status)
        values (${old}, ${inCluster[0]}, 1, 'done'),
               (${old}, ${inCluster[1]}, 2, 'pending'),
               (${old}, ${inCluster[2]}, 3, 'pending')`);

  const u = await dayBefore.undone({ notify, force: true });
  eqq('the day is reported', u.sent, 1);
  eqq('and a manager hears about it once', notices(mgr, 'undone'), 1);
  const undoneSays = lastBody(mgr, 'undone');
  yes('it counts the stops, not the days', /2 stops/.test(undoneSays), undoneSays);
  yes('and says what it is not', /not skipped/i.test(undoneSays));

  // A reason is always required, so the figure the brief asked for cannot
  // move. Worth asserting rather than leaving as a claim in a comment.
  const noReason = await fetch(`${BASE}/api/plan/stops/${psql1(
    `select id from plan_stops where plan_id = ${plan} order by seq limit 1`
  )}`, {
    method: 'PATCH',
    headers: { cookie: mgrCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'skipped' }),
  });
  eqq('a skip with no reason is refused', noReason.status, 400);

  await db.pool.end();
  cleanup();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { cleanup(); console.error(e); process.exit(1); });
