// A day that has finished is finished.
//
// A day plan used to be workable for ever. A rep could open last Wednesday's
// route on Monday and walk it — set out, arrive, run the encounter, write the
// debrief — and the visit logged with Monday's timestamp against Wednesday's
// plan. A day that went badly could be tidied up afterwards into a day that
// looks like it went fine, and four stops that never happened would read as
// four stops that did.
//
// The practices were never the problem: an unvisited stop does not update a
// site's last-visit date, so the site stays due, and the route builder only
// looks at stops from today onwards, so it is free to plan the practice
// again. This suite holds both halves — the old route is closed, and the
// practices are still in the pool — because fixing the first by losing the
// second would be worse than the bug.
//
// It also covers the thing found while proving the bug: arriving at that
// stale stop moved the practice's coordinates to a point 22 km away and
// marked them "rep confirmed", which outranks everything and is never
// revisited.
//
// Needs the server on :3000, Postgres on :5433 and the demo accounts.
//
//   node test/stale-routes.js

require('dotenv').config();
const db = require('../src/db');
const { todayIn } = require('../src/clock');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let PASS = 0, FAIL = 0;
const ok = (l, x = '') => (PASS++, console.log(`ok    ${l.padEnd(58)} ${x}`));
const bad = (l, x = '') => (FAIL++, console.log(`FAIL  ${l.padEnd(58)} ${x}`));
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
  if (r.status !== 200) throw new Error(`cannot sign in as ${email}: ${JSON.stringify(r.data)}`);
}

// Build a route for the rep, then move the whole day into the past. Cheaper
// and far more exact than waiting until tomorrow, and it is the same thing
// from every piece of code that reads the date.
async function planInThePast(daysAgo, stops = 3) {
  const rep = await db.one("SELECT id FROM users WHERE role = 'rep' AND active ORDER BY id LIMIT 1");
  await db.query('DELETE FROM day_plans WHERE user_id = $1', [rep.id]);
  await signIn('manager@example.test');
  // Not simply the first zone: plenty of them have nothing visitable on a
  // given day — appointment-only practices and prescribers who are in on
  // other days are held back — and a suite that fails because it picked a
  // quiet county is a suite nobody trusts.
  const zones = await db.many(
    `SELECT z.name, count(s.id) AS n FROM zones z
       JOIN sites s ON s.zone_id = z.id AND s.active
      GROUP BY z.name ORDER BY n DESC`);
  let built = null;
  for (const z of zones) {
    built = await post('/api/plan', { user_id: rep.id, date: todayIn(), zone: z.name, n: stops });
    if (built.status === 200 || built.status === 201) break;
  }
  if (!built || (built.status !== 200 && built.status !== 201)) {
    throw new Error(`could not build a route in any zone: ${JSON.stringify(built && built.data)}`);
  }
  const plan = await db.one(
    'SELECT id FROM day_plans WHERE user_id = $1 AND plan_date = $2', [rep.id, todayIn()]);
  await db.query(
    `UPDATE day_plans SET plan_date = current_date - $2::int WHERE id = $1`, [plan.id, daysAgo]);
  return { rep, planId: plan.id };
}

(async () => {
  // A rep can only have one encounter open at a time, and an earlier suite
  // (or a hand-run probe) can leave one standing.
  await db.query(
    `DELETE FROM visits WHERE status = 'in_progress'`);
  const { rep, planId } = await planInThePast(4);
  const stop = await db.one(
    `SELECT ps.id, ps.site_id FROM plan_stops ps
      WHERE ps.plan_id = $1 AND ps.status = 'pending' ORDER BY ps.seq LIMIT 1`, [planId]);

  // ------------------------------------------------- the day is closed ----
  console.log('=== a route whose day has gone cannot be worked ===');
  await signIn('rep@example.test');
  {
    const out = await post(`/api/stops/${stop.id}/en-route`, {});
    is('setting out is refused', 409, out.status);
    yes('and says which day it was for', /which has finished/.test(out.data.error || ''),
      out.data.error);
    yes('and that the practice is not lost',
      /still due/.test(out.data.error || ''));
    yes('flagged so a screen can say something of its own', out.data.stale_plan === true);

    is('arriving is refused too', 409,
      (await post(`/api/stops/${stop.id}/arrive`, { lat: 39.3, lng: -84.4, accuracy_m: 10 })).status);
    is('and so is starting an encounter on it', 409,
      (await post('/api/encounters', { stop_id: stop.id })).status);

    const row = await db.one('SELECT status, arrived_at FROM plan_stops WHERE id = $1', [stop.id]);
    is('the stop is untouched', 'pending', row.status);
    yes('with no arrival written', row.arrived_at === null);
  }

  // The practice is not being withheld — only the dead route is closed.
  console.log('\n=== but the practice is still there to visit ===');
  {
    const walkIn = await post('/api/encounters', { site_id: stop.site_id });
    is('a walk-in at the same practice today is fine', 201, walkIn.status);
    yes('and belongs to no plan, because there is no route today',
      walkIn.data.encounter.plan_id === null);
    await post(`/api/encounters/${walkIn.data.encounter.id}/abandon`, { reason: 'test cleanup' });
  }

  console.log('\n=== and it goes back in the pool for a new route ===');
  {
    await signIn('manager@example.test');
    const zone = await db.one(
      'SELECT z.name FROM zones z JOIN sites s ON s.zone_id = z.id WHERE s.id = $1', [stop.site_id]);
    const built = await post('/api/plan',
      { user_id: rep.id, date: todayIn(), zone: zone.name, n: 10 });
    yes('a route builds for today', built.status === 200 || built.status === 201, built.status);
    const back = await db.one(
      `SELECT ps.id FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
        WHERE p.user_id = $1 AND p.plan_date = $2 AND ps.site_id = $3`,
      [rep.id, todayIn(), stop.site_id]);
    yes('and the practice nobody got to is on it', !!back,
      back ? `stop ${back.id}` : 'not planned — the missed stop was lost');
  }

  // ----------------------------------------------- what a manager is told --
  console.log('\n=== the manager is told the day fell short ===');
  {
    const r = await get('/api/plans/missed?days=14');
    is('the endpoint answers', 200, r.status);
    const day = (r.data.items || []).find((d) => d.plan_id === planId);
    yes('the short day is listed', !!day, day && day.date);
    yes('with who it was', !!day && day.person === 'Sam Rep', day && day.person);
    yes('how many never happened', !!day && day.missed > 0, day && `${day.missed} of ${day.planned}`);
    yes('and which practices they were',
      !!day && Array.isArray(day.sites) && day.sites.length === day.missed,
      day && day.sites && day.sites.length);
    yes('the total adds up', r.data.total >= (day ? day.missed : 0), String(r.data.total));

    // Today's route has not finished, so it is not a shortfall yet.
    const today = (r.data.items || []).find((d) => d.date === todayIn());
    yes("today's route is not counted as missed", !today);

    await signIn('rep@example.test');
    is('a rep cannot read other people\'s shortfalls', 403,
      (await get('/api/plans/missed')).status);
    await signIn('manager@example.test');
  }

  // ------------------------------- finishing what was already started -----
  console.log('\n=== work already under way can still be finished ===');
  {
    // An encounter that starts at ten to midnight and ends after it. The stop
    // is mid-flight, so the date guard has to stand aside or the rep is
    // locked out of their own debrief.
    const second = await db.one(
      `SELECT id FROM plan_stops WHERE plan_id = $1 AND status = 'pending' ORDER BY seq LIMIT 1`,
      [planId]);
    if (!second) {
      ok('no second stop on that old plan to test with', 'skipped');
    } else {
      await db.query(
        `UPDATE plan_stops SET status = 'arrived', arrived_at = now() - interval '20 minutes'
          WHERE id = $1`, [second.id]);
      await signIn('rep@example.test');
      const r = await post('/api/encounters', { stop_id: second.id });
      is('an encounter on a stop already arrived at goes ahead', 201,
        r.status === 201 ? 201 : `${r.status} ${r.data && r.data.error}`);
      if (r.status === 201) await post(`/api/encounters/${r.data.encounter.id}/abandon`, { reason: 'test cleanup' });
      await db.query(`UPDATE plan_stops SET status = 'pending', arrived_at = NULL WHERE id = $1`,
        [second.id]);
    }
  }

  // ------------------------------------------- where the rep is standing --
  console.log('\n=== an arrival never moves a practice ===');
  {
    await signIn('manager@example.test');
    const plan = await db.one(
      'SELECT id FROM day_plans WHERE user_id = $1 AND plan_date = $2', [rep.id, todayIn()]);
    const s = await db.one(
      `SELECT ps.id, ps.site_id, si.lat, si.lng FROM plan_stops ps
         JOIN sites si ON si.id = ps.site_id
        WHERE ps.plan_id = $1 AND si.lat IS NOT NULL ORDER BY ps.seq LIMIT 1`, [plan.id]);
    const reset = async () => db.query(
      `UPDATE plan_stops SET status = 'pending', arrived_at = NULL WHERE id = $1;`, [s.id]);
    const asCentroid = async () => db.query(
      `UPDATE sites SET geo_source = 'zip_centroid', lat = $2, lng = $3 WHERE id = $1`,
      [s.site_id, s.lat, s.lng]);

    await signIn('rep@example.test');

    // The case this used to be written for: a practice sitting on its ZIP
    // centre, a rep standing at the door, an accurate fix. It used to take
    // the fix and call the practice found. It no longer does — a rep's
    // position says where the building is, not whether it is the right
    // building, and several of these addresses are somebody else's.
    await asCentroid(); await reset();
    const here = await post(`/api/stops/${s.id}/arrive`,
      { lat: s.lat, lng: s.lng, accuracy_m: 12 });
    is('an accurate fix at the door is accepted', 200, here.status);
    is('and the practice keeps its ZIP centre', 'zip_centroid',
      (await db.one('SELECT geo_source FROM sites WHERE id = $1', [s.site_id])).geo_source);
    const after = await db.one('SELECT lat, lng FROM sites WHERE id = $1', [s.site_id]);
    is('and its coordinates are untouched', String(s.lat), String(after.lat));

    // Nor does a fix from somewhere else entirely.
    await asCentroid(); await reset();
    await post(`/api/stops/${s.id}/arrive`,
      { lat: Number(s.lat) + 0.21, lng: Number(s.lng), accuracy_m: 10 });
    const far = await db.one('SELECT lat, lng, geo_source FROM sites WHERE id = $1', [s.site_id]);
    is('a fix twenty kilometres out leaves it alone', 'zip_centroid', far.geo_source);
    is('coordinates still untouched', String(s.lat), String(far.lat));

    // The distance is still recorded — it is what tells a manager the rep
    // was nowhere near the listed address.
    yes('the distance from the listed address is reported',
      typeof here.data.meters_from_site === 'number');

    await asCentroid();
    await reset();
  }

  // Leave nothing behind: a plan dated in the past is exactly what the next
  // suite's "missed stops" count would pick up.
  await db.query('DELETE FROM day_plans WHERE user_id = $1', [rep.id]);

  console.log(`\npassed ${PASS}   failed ${FAIL}`);
  await db.pool.end();
  process.exit(FAIL ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  try { await db.pool.end(); } catch { /* already closed */ }
  process.exit(1);
});
