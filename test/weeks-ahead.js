// The rotation as a calendar, not as a pattern.
//
// The rotation card shows the template — which weekday of which week of the
// cycle belongs to whom. True, and not the thing a manager looks at before
// saying a week is fine. "Every third Tuesday Sam has the north end" does
// not answer "is the first week of December any good"; for that you need the
// days themselves, with what landed on them and what they cost.
//
// What this checks:
//
//   A cell carries the four numbers that decide whether a day is worth
//   driving: stops, miles, visits somebody agreed to, and practices carried
//   over from a day that missed them.
//   A day over the mileage threshold is flagged, and the threshold is a
//   setting rather than a constant.
//   Miles are worked out from the stops each time, not stored — a day whose
//   stops change reports different miles without anything being rebuilt.
//   A day with no cluster recorded takes the name of wherever most of its
//   stops are, so a hand-built day reads like a rotation-built one.
//   A weekday that has been and gone is not an invitation to plan it.
//
//   node test/weeks-ahead.js

const { chromium } = require('playwright');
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

const made = { plans: [] };
let savedRouting = null;

function cleanup() {
  for (const id of made.plans) {
    try {
      psql(`delete from plan_stops where plan_id = ${id}; delete from day_plans where id = ${id};`);
    } catch { /* best effort */ }
  }
  if (savedRouting !== null) {
    try {
      psql(`update settings set value = '${savedRouting.replace(/'/g, "''")}'
            where key = 'routing'`);
    } catch { /* best effort */ }
  }
}

(async () => {
  const mgr = psql("select email from users where role = 'manager' order by id limit 1");
  const rep = psql1("select id from users where role = 'rep' and active order by id limit 1");
  const today = psql1("select (now() at time zone 'America/New_York')::date");
  savedRouting = psql1("select value::text from settings where key = 'routing'");

  // A day far enough ahead that nothing else in the suite is using it, and a
  // cluster with enough placed practices to make a measurable route.
  const soon = psql1(`select (date '${today}' + 10)::date`);
  const cluster = psql1(`select s.cluster_id from sites s
                          where s.active and s.lat is not null and s.cluster_id is not null
                          group by s.cluster_id having count(*) >= 3
                          order by count(*) desc limit 1`);

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/tile|favicon|net::/i.test(m.text())) errors.push(m.text());
  });
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', mgr);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });

  const grid = (weeks = 4) => page.evaluate(async (w) => {
    const r = await fetch(`/api/schedule/grid?weeks=${w}`);
    return r.ok ? r.json() : null;
  }, weeks);

  // ---- a day, with an anchor and a carried-over stop ----------------------
  const plan = psql1(`insert into day_plans (user_id, plan_date, created_by)
                      values (${rep}, '${soon}', ${rep}) returning id`);
  made.plans.push(plan);
  psql(`insert into plan_stops (plan_id, site_id, seq, status, anchor_at, carried_over)
        select ${plan}, s.id, s.n, 'pending',
               case when s.n = 1 then time '10:30' else null end,
               s.n = 2
          from (select id, row_number() over (order by id) n
                  from sites
                 where active and lat is not null and cluster_id = ${cluster}
                 order by id limit 3) s`);

  let g = await grid(4);
  const day = (g.days || []).find((d) => d.date === soon);
  yes('the day is in the grid', !!day, soon);
  eqq('with its stop count', day.stops, 3);
  eqq('the visit somebody agreed to is counted', day.booked, 1);
  eqq('so is the one carried over', day.carried, 1);
  yes('and it has been measured', Number.isFinite(day.miles) && day.miles > 0,
    `${day.miles} mi`);

  // No cluster was recorded against this plan, so the cell takes its name
  // from wherever most of its stops are. A hand-built day should read like a
  // rotation-built one.
  const label = psql1(`select label from clusters where id = ${cluster}`);
  yes('an unlabelled day is named after its stops',
    day.cluster && day.cluster.startsWith(label), `${day.cluster} / ${label}`);

  // ---- miles are worked out, not stored ----------------------------------
  //
  // Not "the number changed": miles are reported in whole miles, and dropping
  // a stop that was on the way back can leave the same figure honestly. What
  // proves it is derived rather than stored is that it follows the stops all
  // the way down — a day with nothing on it has no mileage at all, and a
  // stored figure would still be sitting there.
  const before = day.miles;
  psql(`delete from plan_stops where plan_id = ${plan}
          and seq = (select max(seq) from plan_stops where plan_id = ${plan})`);
  g = await grid(4);
  const after = (g.days || []).find((d) => d.date === soon);
  eqq('a stop removed leaves two', after.stops, 2);
  yes('and the day is no further than it was', after.miles <= before,
    `${before} mi then ${after.miles} mi`);

  psql(`delete from plan_stops where plan_id = ${plan}`);
  g = await grid(4);
  const empty = (g.days || []).find((d) => d.date === soon);
  eqq('an empty day has no stops', empty.stops, 0);
  yes('and no mileage either', empty.miles == null, String(empty.miles));

  // Put them back for the screen checks below.
  psql(`insert into plan_stops (plan_id, site_id, seq, status, anchor_at, carried_over)
        select ${plan}, s.id, s.n, 'pending',
               case when s.n = 1 then time '10:30' else null end,
               s.n = 2
          from (select id, row_number() over (order by id) n
                  from sites
                 where active and lat is not null and cluster_id = ${cluster}
                 order by id limit 3) s`);

  // ---- the long-day flag is a setting, not a constant --------------------
  g = await grid(4);
  const back = (g.days || []).find((d) => d.date === soon);
  yes('nothing is flagged at the default threshold', !back.long_day,
    `${back.miles} mi under ${g.long_day_miles}`);

  psql(`update settings set value = '{"long_day_miles": 1}' where key = 'routing'`);
  g = await grid(4);
  const flagged = (g.days || []).find((d) => d.date === soon);
  eqq('the threshold is read from settings', g.long_day_miles, 1);
  yes('and a day over it is flagged', flagged.long_day === true);

  psql(`update settings set value = '{"long_day_miles": 120}' where key = 'routing'`);

  // ---- on the screen ------------------------------------------------------
  await page.goto(`${BASE}/assign`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.rgrid', { timeout: 20000 });
  await page.waitForTimeout(1200);

  eqq('four weeks are drawn', await page.locator('.rweek').count(), 4);
  const text = (await page.locator('#rotGrid').textContent()).replace(/\s+/g, ' ');
  yes('the cell names the cluster', text.includes(label), text.slice(0, 80));
  yes('and says what is booked', /booked/.test(text));
  yes('and what is carried over', /carried/.test(text));

  // A weekday already behind us is not an invitation to plan it: the grid
  // starts on the Monday of the current week, so up to four of its days have
  // been and gone, and a link offering to build a route for last Tuesday is
  // a press that cannot do anything.
  const goneLinks = await page.locator('.rday.is-gone a.rcell.is-empty').count();
  eqq('a day that has gone offers nothing to press', goneLinks, 0);

  yes('nothing threw', !errors.length, errors.slice(0, 2).join(' | ').slice(0, 120));

  await browser.close();
  cleanup();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { cleanup(); console.error(e); process.exit(1); });
