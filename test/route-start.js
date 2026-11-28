// A route measured from where the rep actually set off.
//
// Every day was solved out from the pharmacy, because that was the only fixed
// point the solver had. Right for a day that starts at the pharmacy, wrong
// for a rep leaving home in Dayton: the first leg gets costed as the home base
// to Dayton and back, and the order of the whole morning is chosen to suit a
// drive nobody is making.
//
// Mid-route this was already right — re-ordering runs from the last stop the
// rep settled. The gap was only before the first one, which is the moment the
// shape of the day gets decided.
//
// Two halves, and the second is the one that was quietly broken. Solving from
// the rep's start is no use if the result is then judged from the pharmacy:
// the better order comes back longer, gets thrown away, and the button
// reports no change while the rep drives to Cincinnati and back for nothing.
//
//   node test/route-start.js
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
const get = async (who, p) =>
  (await fetch(`${BASE}${p}`, { headers: { cookie: jars[who] } })).json();
const post = async (who, p, body) => (await fetch(`${BASE}${p}`, {
  method: 'POST',
  headers: { cookie: jars[who], 'content-type': 'application/json' },
  body: JSON.stringify(body || {}),
})).json();

// Dayton, roughly. Far enough north that which end of the day you start at
// decides the order rather than nudging it.
const DAYTON = { lat: 39.7589, lng: -84.1916 };

// The business date, not the database's. They are the same thing until seven
// in the evening Eastern, when UTC rolls over and CURRENT_DATE becomes
// tomorrow — and then a plan inserted for CURRENT_DATE is a plan the server
// cannot see, because every handler works off todayIn(). Every assertion
// about the start then fails, for the one reason that has nothing to do with
// what is being tested.
const today = () => psql1("SELECT (now() AT TIME ZONE 'America/New_York')::date::text");
const cityOrder = (plan) => (plan.stops || []).map((s) => s.city);

let planId = null;
let repId = null;

function cleanup() {
  if (planId) {
    psql(`DELETE FROM plan_stops WHERE plan_id = ${planId};
          DELETE FROM day_plans WHERE id = ${planId};`);
  }
  psql(`DELETE FROM rep_positions WHERE user_id = ${repId || 0};
        DELETE FROM route_pings WHERE user_id = ${repId || 0};`);
}

async function run() {
  await login('rep', 'rep@example.test');
  await login('mgr', 'manager@example.test');

  repId = psql1("SELECT id FROM users WHERE active AND role = 'rep' ORDER BY id LIMIT 1");
  const day = today();

  // Two practices at each end of the territory. Which pair comes first is the
  // whole question, and with stops in one town there is nothing to see.
  const north = psql(`SELECT id FROM sites WHERE active AND lat IS NOT NULL
                       AND city = 'Dayton' ORDER BY id LIMIT 2`).split('\n');
  const south = psql(`SELECT id FROM sites WHERE active AND lat IS NOT NULL
                       AND city = 'Cincinnati' ORDER BY id LIMIT 2`).split('\n');
  if (north.length < 2 || south.length < 2) {
    bad('fixtures', 'need two practices in each of Dayton and Cincinnati');
    return;
  }

  psql(`DELETE FROM plan_stops WHERE plan_id IN
          (SELECT id FROM day_plans WHERE user_id = ${repId} AND plan_date = '${day}');
        DELETE FROM day_plans WHERE user_id = ${repId} AND plan_date = '${day}';`);
  planId = psql1(`INSERT INTO day_plans (user_id, plan_date)
                  VALUES (${repId}, '${day}') RETURNING id`);
  const seed = [...north, ...south];
  seed.forEach((id, i) => psql(
    `INSERT INTO plan_stops (plan_id, site_id, seq, status)
     VALUES (${planId}, ${id}, ${i + 1}, 'pending')`));

  // ---- with no start recorded, the pharmacy decides ----------------------
  {
    const r = await post('mgr', `/api/plan/${planId}/optimize`);
    const order = cityOrder(r.plan || {});
    is('with no start, the day begins near the pharmacy', order[0], 'Cincinnati');
    is('  and finishes at the far end', order[order.length - 1], 'Dayton');
    is('  and the plan reports no start', (r.plan || {}).start, 'null');
  }

  // ---- the phone says where the rep is ----------------------------------
  {
    const r = await post('rep', '/api/position', { ...DAYTON, accuracy_m: 10 });
    yes('a position is accepted', !r.error, JSON.stringify(r).slice(0, 60));
    const row = psql1(`SELECT start_source FROM day_plans WHERE id = ${planId}`);
    is('  and becomes the day start', row, 'phone');
    const at = psql1(`SELECT start_at IS NOT NULL FROM day_plans WHERE id = ${planId}`);
    is('  stamped with when', at, 't');
  }

  // ---- a later position does not move it --------------------------------
  //
  // Otherwise the "start" follows the rep around all day and means nothing.
  {
    await post('rep', '/api/position', { lat: 39.10, lng: -84.51, accuracy_m: 10 });
    const lat = psql1(`SELECT round(start_lat::numeric, 3) FROM day_plans WHERE id = ${planId}`);
    is('a later position leaves the start alone', lat, '39.759');
  }

  // ---- and now the order flips ------------------------------------------
  {
    const r = await post('mgr', `/api/plan/${planId}/optimize`);
    const order = cityOrder(r.plan || {});
    is('starting in Dayton, the day begins there', order[0], 'Dayton');
    is('  and works back toward the pharmacy', order[order.length - 1], 'Cincinnati');
    yes('  and it is recorded as a change worth making', r.changed === true,
      `saved ${r.saved_miles}`);
    yes('  that saves miles rather than costing them',
      Number(r.saved_miles) >= 0, String(r.saved_miles));
  }

  // ---- the plan says where it is measured from --------------------------
  {
    const p = await get('rep', '/api/plan');
    const plan = p.plan || p;
    const st = plan.start || {};
    is('the rep plan carries the start', Math.round(Number(st.lat) * 1000), 39759);
    yes('  with the pharmacy still there beside it',
      !!(plan.base && plan.base.lat != null));
    // The first leg is the only one this changes, and it has to be measured
    // from Dayton rather than from the home base.
    const first = (plan.stops || [])[0] || {};
    yes('  and the first leg is measured from the start',
      first.leg && Number(first.leg.miles) < 30,
      `${first.city} ${(first.leg || {}).miles}`);
  }

  // ---- the manager can see it --------------------------------------------
  //
  // "The first leg looks wrong" and "they started from home" are the same
  // fact, and only one of them was visible.
  {
    const t = await get('mgr', `/api/timeline?user_id=${repId}&date=${day}`);
    is('the timeline is a route', t.kind, 'route');
    yes('  and carries where it began', !!(t.start && t.start.lat != null),
      JSON.stringify(t.start || null).slice(0, 60));
    is('  saying it came from the phone', (t.start || {}).source, 'phone');
  }

  // ---- a part-driven day is still measured from the last stop -----------
  //
  // This already worked and must keep working: re-optimising from the start
  // of the day once the rep is three stops in would send them back across
  // town.
  {
    const firstStop = psql1(
      `SELECT id FROM plan_stops WHERE plan_id = ${planId} ORDER BY seq LIMIT 1`);
    psql(`UPDATE plan_stops SET status = 'done' WHERE id = ${firstStop}`);
    const r = await post('mgr', `/api/plan/${planId}/optimize`);
    const stops = (r.plan || {}).stops || [];
    is('a settled stop stays at the front', (stops[0] || {}).stop_id, firstStop);
    yes('  and the rest are ordered after it', stops.length === seed.length);
  }
}

run()
  .catch((e) => bad('threw', e.message))
  .then(() => {
    try { cleanup(); } catch (e) { /* best effort */ }
    console.log(`\npassed ${pass}   failed ${fail}`);
    process.exitCode = fail ? 1 : 0;
  });
