// A day's figures are the day's figures.
//
// /api/review/day hung two tables off one plan — plan_stops and visits —
// and joined both at once. Postgres does what it is told: five stops and
// three visits is fifteen rows. So the day read "15 stops", "9 done", and
// counted every visit's minutes three times over.
//
// It is the kind of wrong that looks plausible. Nobody checks a stop count
// against the route they built, and triple the time on site reads as a good
// day. It only shows up when you multiply it out on purpose, which is what
// this file does: a known route, a known set of visits, and arithmetic done
// by hand rather than by the same query under test.
//
//   node test/review-day-counts.js

const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();
const psql1 = (sql) => psql(sql).split('\n')[0].trim();

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(52)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(52)} ${extra}`); fail++; };
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

async function login() {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: psql1("select email from users where role = 'manager' order by id limit 1"),
      password: PW,
    }),
  });
  if (!r.ok) throw new Error(`login ${r.status}`);
  return (r.headers.get('set-cookie') || '').split(';')[0];
}

(async () => {
  const rep = psql1("select id from users where role = 'rep' and active order by id limit 1");
  const day = psql1("select (now() at time zone 'America/New_York')::date::text");
  const zone = psql1('select id from zones order by id limit 1');

  // Five stops. Three of them visited, for 10, 20 and 30 minutes. Two left
  // pending. Every figure below follows from those numbers alone.
  const STOPS = 5, VISITS = [600, 1200, 1800];
  psql(`delete from visits where user_id = ${rep};
        delete from plan_stops where plan_id in (select id from day_plans where user_id = ${rep});
        delete from day_plans where user_id = ${rep};`);
  const plan = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                      values (${rep}, '${day}', ${zone}, ${rep}) returning id`);
  psql(`insert into plan_stops (plan_id, site_id, seq, status)
        select ${plan}, id, row_number() over (order by id),
               case when row_number() over (order by id) <= ${VISITS.length}
                    then 'done' else 'pending' end
          from (select id from sites where active and lat is not null
                 order by id limit ${STOPS}) s`);
  const sites = psql(`select site_id from plan_stops where plan_id = ${plan}
                       order by seq limit ${VISITS.length}`).split('\n');
  VISITS.forEach((secs, i) => {
    psql(`insert into visits (site_id, user_id, plan_id, status, outcome,
                              checked_in_at, duration_seconds, meters_from_site)
          values (${Number(sites[i])}, ${rep}, ${plan}, 'complete', 'staff',
                  now() - interval '${i + 1} hours', ${secs}, 30)`);
  });

  const cookie = await login();
  const r = await fetch(`${BASE}/api/review/day?date=${day}`, { headers: { cookie } });
  const d = await r.json();
  const mine = (d.routes || []).find((x) => Number(x.user_id) === Number(rep));

  if (!mine) { bad('the day has a row for the rep'); } else {
    // Five stops are five stops, however many visits hang off the same plan.
    eqq('stops are counted once each', mine.stops, STOPS);
    eqq('and so are the done ones', mine.done, VISITS.length);
    eqq('and the pending ones', mine.pending, STOPS - VISITS.length);
    eqq('time on site is the sum of the visits, once',
      mine.seconds_inside, VISITS.reduce((a, b) => a + b, 0));
    // The specific shape of the old bug: stops × visits.
    const multiplied = STOPS * VISITS.length;
    if (Number(mine.stops) === multiplied) {
      bad('stops were multiplied by visits', `${mine.stops} = ${STOPS}×${VISITS.length}`);
    } else {
      ok('not stops × visits', `${mine.stops}, not ${multiplied}`);
    }
  }

  // A plan with no visits at all must still report its stops, which is the
  // case a LEFT JOIN gets right and an inner one would quietly drop.
  psql(`delete from visits where plan_id = ${plan}`);
  const r2 = await fetch(`${BASE}/api/review/day?date=${day}`, { headers: { cookie } });
  const d2 = await r2.json();
  const mine2 = (d2.routes || []).find((x) => Number(x.user_id) === Number(rep));
  eqq('a route nobody has worked still shows its stops', mine2 && mine2.stops, STOPS);
  eqq('with no time on site', mine2 && mine2.seconds_inside, 0);

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
