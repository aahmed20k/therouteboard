// The end of a rep's day.
//
// Two things that go together: the route no longer comes back to the pharmacy,
// and the rep says when they are done.
//
// The mileage half is the one worth being careful about. Dropping the return
// leg from the total is easy and would be half a fix — a loop and an open path
// are different problems with different answers, so the *order* has to change
// too. A loop wants the stops arranged around the pharmacy; an open day wants
// them strung outward, so the furthest one comes last. Getting the total right
// while leaving the order solved for a loop would quietly cost the rep miles
// on every day, and no total would ever show it.
//
//   node test/day-end.js
//
// Needs the server on :3000 and a seeded database.

const { execFileSync } = require('child_process');
const routeplan = require('../src/routeplan');
const scoring = require('../src/scoring');
const rules = require('../src/visitrules');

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

const jars = {};
async function login(who, email) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  if (!r.ok) throw new Error(`${who} sign-in failed ${r.status}`);
  jars[who] = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
}
const get = async (who, p) => {
  const r = await fetch(`${BASE}${p}`, { headers: { cookie: jars[who] } });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const post = async (who, p, body) => {
  const r = await fetch(`${BASE}${p}`, {
    method: 'POST',
    headers: { cookie: jars[who], 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: r.status, data: await r.json().catch(() => null) };
};

// ---------------------------------------------- the solver, on its own ------
//
// Pure, so no server and no database: four practices spread round the compass
// from a base in the middle. A loop can start either way round and come back;
// an open path has to commit, and the two cannot have the same answer.
function solverChecks() {
  console.log('\n=== an open day is solved as an open day ===');

  // Two practices in a line due north of the base, the second further out,
  // and one off to the east. Chosen because it is the smallest layout where
  // the two problems have strictly different answers rather than a tie: on a
  // straight line a loop is always twice the span whichever way round it
  // goes, so a line proves nothing.
  const base = { id: 0, lat: 39.34, lng: -84.40 };
  const stops = [
    { id: 1, lat: 39.385, lng: -84.40 },   // north
    { id: 2, lat: 39.400, lng: -84.40 },   // further north
    { id: 3, lat: 39.340, lng: -84.37 },   // east, close to home
  ];

  const loop = rules.orderAround(base, stops, () => null);
  const open = rules.orderAround(base, stops, () => null, { endAt: routeplan.OPEN });

  const loopMiles = scoring.routeLegs(base, loop, { back: true }).totalMiles;
  const openMiles = scoring.routeLegs(base, open).totalMiles;

  yes('a loop comes back to where it started',
    scoring.routeLegs(base, loop, { back: true }).back !== null);
  yes('an open day has no leg home',
    scoring.routeLegs(base, open).back === null);

  // Which of the two northern practices comes last is the hinge. Closing the
  // loop makes it cheaper to turn round at the far one and call at the near
  // one on the way back; with nothing to come back for, there is no reason to
  // double back and the day ends at the far one.
  is('a loop turns round and finishes nearer home', loop[loop.length - 1].id, 1);
  is('an open day finishes at the furthest stop', open[open.length - 1].id, 2);
  is('the whole order differs, not just the last stop',
    `${loop.map((x) => x.id).join('')} ${open.map((x) => x.id).join('')}`, '321 312');

  yes('and the open day is shorter', openMiles < loopMiles,
    `${openMiles.toFixed(1)} mi open vs ${loopMiles.toFixed(1)} mi as a loop`);

  // The order is what makes it shorter, not the arithmetic. Measure the loop's
  // order as an open day and it is worse than the order solved for one — if
  // these came out equal, the solver is still solving a loop and only the
  // total was changed.
  const loopOrderOpen = scoring.routeLegs(base, loop).totalMiles;
  yes('the order changed, not just the total', openMiles < loopOrderOpen - 0.01,
    `${openMiles.toFixed(1)} mi vs ${loopOrderOpen.toFixed(1)} mi for the loop's order`);

  // And the totals still add up by hand.
  const byHand = scoring.roadMiles(base, open[0])
    + open.slice(1).reduce((a, s, i) => a + scoring.roadMiles(open[i], s), 0);
  yes('the open total is the legs and nothing else',
    Math.abs(openMiles - byHand) < 0.01, `${openMiles.toFixed(2)} vs ${byHand.toFixed(2)}`);

  // An explicit end point still works — it is how a part-driven day is
  // re-ordered from wherever the rep is standing.
  const toBase = rules.orderAround(base, stops, () => null, { endAt: base });
  is('an explicit end point behaves like a loop',
    toBase.map((s) => s.id).join(','), loop.map((s) => s.id).join(','));
}

// ------------------------------------------------- end to end ---------------
async function serverChecks() {
  await login('rep', 'rep@example.test');
  await login('mgr', 'manager@example.test');
  await login('other', 'leaver@example.test').catch(() => {});

  const repId = psql1("SELECT id FROM users WHERE email = 'rep@example.test'");
  const today = psql1("SELECT (now() AT TIME ZONE 'America/New_York')::date::text");

  psql(`DELETE FROM plan_stops WHERE plan_id IN
          (SELECT id FROM day_plans WHERE user_id = ${repId});
        DELETE FROM day_plans WHERE user_id = ${repId};`);

  const zone = psql1(`SELECT z.name FROM zones z
                       WHERE EXISTS (SELECT 1 FROM sites s
                                      WHERE s.zone_id = z.id AND s.active)
                       ORDER BY z.id LIMIT 1`);
  const made = await post('rep', '/api/plan', { zone, stops: 5 });
  is('a route builds', made.status, 201);

  console.log('\n=== the route does not come back ===');
  const plan = (await get('rep', '/api/plan')).data.plan;
  yes('the plan has stops', (plan.stops || []).length > 0, `${(plan.stops || []).length}`);
  is('no return leg is offered to the screen', plan.return_leg, 'null');
  yes('and the total is the legs out', plan.total_miles > 0, `${plan.total_miles} mi`);

  // The total must equal the legs the screen draws. If a drive home were still
  // in there, the sum of the legs would come up short of the total.
  const legSum = (plan.stops || []).reduce((a, s) => a + ((s.leg && s.leg.miles) || 0), 0);
  yes('the total is exactly the legs shown', Math.abs(legSum - plan.total_miles) < 1,
    `legs ${legSum.toFixed(1)} vs total ${plan.total_miles}`);

  console.log('\n=== the rep ends the day ===');
  is('nothing has ended it yet', plan.ended_at, 'null');

  const end = await post('rep', `/api/plan/${plan.id}/end`, { lat: 39.31, lng: -84.40 });
  is('End today is accepted', end.status, 200);
  yes('it comes back ended', !!(end.data && end.data.ended_at));
  yes('it counts the day up', typeof (end.data || {}).stops === 'number',
    `${(end.data || {}).done} of ${(end.data || {}).stops}`);

  // The message is the point of the button as much as the column is.
  const msg = (end.data || {}).message || '';
  yes('it thanks them by their first name', /^Thank you so much for your hard work today, Sam\./.test(msg), msg.slice(0, 60));
  yes('and says the rest of it', /integral part of our team/.test(msg));
  yes('first name only, not the full name', !/Sam Rep/.test(msg));

  is('the day is marked ended in the table',
    psql1(`SELECT (ended_at IS NOT NULL)::text FROM day_plans WHERE id = ${plan.id}`), 'true');
  yes('and where they finished is kept',
    psql1(`SELECT (ended_lat IS NOT NULL)::text FROM day_plans WHERE id = ${plan.id}`) === 'true');

  const again = await post('rep', `/api/plan/${plan.id}/end`, {});
  is('tapping it twice is not an error', again.status, 200);
  is('and it says so', again.data && again.data.already_ended, 'true');
  is('the first time stands', again.data.ended_at, end.data.ended_at);

  console.log('\n=== after the day is ended ===');
  // Nothing is locked. A rep who remembers something in the car park should be
  // able to put it in; the day being closed is not a reason to lose a visit.
  const stop = (plan.stops || [])[0];
  const route = await post('rep', `/api/stops/${stop.stop_id}/en-route`, {});
  yes('a stop can still be worked afterwards', route.status < 400, `${route.status}`);

  const reloaded = (await get('rep', '/api/plan')).data.plan;
  yes('the screen knows the day ended', !!reloaded.ended_at);

  console.log('\n=== the manager can see it ended ===');
  //
  // The column is only half the feature. A day that was finished and a day
  // that was walked away from look identical in the replay — same stops, same
  // gaps — and the whole reason for recording the end was to tell them apart.
  const tl = await get('mgr', `/api/timeline?user_id=${repId}&date=${today}`);
  is('the replay loads', tl.status, 200);
  yes('and carries the end of the day', !!(tl.data && tl.data.ended));
  is('at the time the rep tapped it', tl.data.ended.at, end.data.ended_at);
  yes('with where they were', tl.data.ended.lat != null && tl.data.ended.lng != null);

  // A day nobody closed says so by saying nothing, which the screen reads as
  // "not closed" rather than inventing a time.
  psql(`UPDATE day_plans SET ended_at = NULL, ended_lat = NULL, ended_lng = NULL
         WHERE id = ${plan.id}`);
  const open = await get('mgr', `/api/timeline?user_id=${repId}&date=${today}`);
  is('a day nobody closed reports nothing', open.data.ended, 'null');
  await post('rep', `/api/plan/${plan.id}/end`, { lat: 39.31, lng: -84.40 });

  console.log('\n=== whose day it is ===');
  const theirs = await post('mgr', `/api/plan/${plan.id}/end`, {});
  is('a manager may close a day for somebody', theirs.status, 200);

  const nope = await post('rep', '/api/plan/99999999/end', {});
  is('a day that does not exist is a 404', nope.status, 404);

  if (jars.other) {
    const other = await post('other', `/api/plan/${plan.id}/end`, {});
    is("another rep cannot end somebody else's day", other.status, 403);
  }

  psql(`DELETE FROM plan_stops WHERE plan_id = ${plan.id};
        DELETE FROM day_plans WHERE id = ${plan.id};`);
}

(async () => {
  solverChecks();
  await serverChecks();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
