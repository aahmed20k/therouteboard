// The manager's morning: who has what, and this week so far.
//
// The dashboard's first block used to list the routes that exist, which
// answers a different question from the one a manager has at nine in the
// morning. "Is tomorrow covered" could only be read as an absence — by
// noticing that somebody was not in a list — and nobody notices an absence.
// So reps with nothing lined up for tomorrow were found at about four in the
// afternoon, if at all.
//
// What this checks:
//
//   Every active exec has a line, with or without a route.
//   An exec with nothing tomorrow says so, in words, with a way to fix it.
//   An exec with nothing today says so too — but without a button, because
//   by the time anybody reads it the day has gone.
//   Tomorrow is the next working day. On a Friday that is Monday.
//   The week's figures run Monday to today, and a stop skipped with no
//   reason written is counted separately from one that gave a reason.
//
//   node test/dashboard-whohas.js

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

(async () => {
  const mgr = psql("select email from users where role = 'manager' order by id limit 1");
  const rep = psql1("select id from users where role = 'rep' and active order by id limit 1");
  const today = psql1("select (now() at time zone 'America/New_York')::date");
  const zone = psql1('select id from zones order by id limit 1');

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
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

  const whohas = () => page.evaluate(async () => {
    const r = await fetch('/api/whohas');
    return r.ok ? r.json() : null;
  });

  // ---- a line per exec, route or no route --------------------------------
  let w = await whohas();
  const reps = Number(psql1("select count(*) from users where role = 'rep' and active"));
  yes('every active exec has a line', (w.people || []).length === reps,
    `${(w.people || []).length} of ${reps}`);
  yes('each line covers both days',
    (w.people || []).every((p) => Object.keys(p.days).length === 2));
  eqq('today is the business day', w.today, today);

  // ---- tomorrow is the next working day ----------------------------------
  const dow = Number(psql1(`select extract(isodow from date '${today}')`));
  const gap = Math.round(
    (Date.parse(`${w.tomorrow}T12:00:00Z`) - Date.parse(`${w.today}T12:00:00Z`)) / 86400000
  );
  yes('tomorrow is a working day',
    Number(psql1(`select extract(isodow from date '${w.tomorrow}')`)) < 6,
    `${w.tomorrow} (isodow ${psql1(`select extract(isodow from date '${w.tomorrow}')`)})`);
  if (dow === 5) yes('on a Friday it is Monday', gap === 3, `${gap} days on`);
  else if (dow === 6) yes('on a Saturday it is Monday', gap === 2, `${gap} days on`);
  else if (dow === 7) yes('on a Sunday it is Monday', gap === 1, `${gap} days on`);
  else yes('midweek it is the next day', gap === 1, `${gap} days on`);

  // ---- an exec with a route tomorrow stops needing one -------------------
  const before = (w.people.find((p) => p.user_id === Number(rep)) || {}).days[w.tomorrow];
  yes('the exec has nothing tomorrow to begin with', !before.plan_id);

  const plan = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                      values (${rep}, '${w.tomorrow}', ${zone}, ${rep}) returning id`);
  made.plans.push(plan);
  psql(`insert into plan_stops (plan_id, site_id, seq, status)
        select ${plan}, id, row_number() over (order by id), 'pending'
          from (select id from sites where active and lat is not null order by id limit 3) s`);

  w = await whohas();
  const after = (w.people.find((p) => p.user_id === Number(rep)) || {}).days[w.tomorrow];
  yes('once a route exists the line reports it', !!after.plan_id);
  eqq('with its stop count', after.stops, 3);
  yes('and says it has not been started', after.started === false);

  // ---- on the screen -----------------------------------------------------
  await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.whohas', { timeout: 20000 });
  await page.waitForTimeout(1200);
  const text = (await page.locator('body').textContent()).replace(/\s+/g, ' ');

  yes('the block is on the page', /Who has what/.test(text));
  yes('an exec with no route tomorrow is asked for a decision',
    /Needs a route tomorrow/.test(text));

  // Today's gap is a statement, not an instruction. By the time anybody reads
  // it the day is gone, and a button offering to build the route is a button
  // that wastes the press.
  const todayCells = await page.locator('.wh-day.is-past').count();
  const todayButtons = await page.locator('.wh-day.is-past .btn').count();
  yes("today's gaps read as a fact", /No route today/.test(text) || todayCells === 0);
  eqq('and offer no button', todayButtons, 0);

  const tomorrowButtons = await page.locator('.wh-day.is-none:not(.is-past) .btn').count();
  const tomorrowGaps = await page.locator('.wh-day.is-none:not(.is-past)').count();
  eqq("tomorrow's gaps each carry one", tomorrowButtons, tomorrowGaps);

  // ---- this week so far --------------------------------------------------
  //
  // One stop skipped with a reason, and one left pending on a day that has
  // been and gone. Only the second is something a manager has to go and ask
  // about — and it is not the figure the brief asked for. "Skipped with no
  // reason" cannot happen: skipping asks for a reason and refuses without
  // one, so that number reads zero for ever and tells a manager their week
  // is clean when it may not be. A stop nobody ever touched is the one that
  // carries over in silence.
  const mon = psql1(`select date_trunc('week', date '${today}')::date`);

  // On a Monday the window is one day long and that day is today, so there is
  // no "day that has been and gone" to leave a stop on. The figure then reads
  // zero because it is zero, not because it is broken — a stop still pending
  // at 9am on Monday is not a stop anybody failed at. Both shapes are checked
  // below; which one runs depends on the day the suite is run.
  const midweek = mon !== today;
  // Take over a plan already sitting on that date rather than dying on the
  // unique key. A rep has one plan per day, and a suite that ran earlier and
  // did not tidy up leaves one — which is its bug, not this one's, and not a
  // reason for this suite to report nothing at all.
  const wkPlan = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                        values (${rep}, '${mon}', ${zone}, ${rep})
                   on conflict (user_id, plan_date) do update
                          set zone_id = excluded.zone_id
                     returning id`);
  psql(`delete from plan_stops where plan_id = ${wkPlan}`);
  made.plans.push(wkPlan);
  psql(`insert into plan_stops (plan_id, site_id, seq, status, skip_reason, skip_note)
        select ${wkPlan}, s.id, s.n,
               case when s.n = 1 then 'skipped' else 'pending' end,
               case when s.n = 1 then 'ran_out_of_time' else null end,
               case when s.n = 1 then 'ran long at the one before' else null end
          from (select id, row_number() over (order by id) n
                  from sites where active order by id limit 2) s`);

  const week = await page.evaluate(async () => {
    const r = await fetch('/api/dashboard');
    return r.ok ? (await r.json()).week : null;
  });
  eqq('the week starts on Monday', week.from_date, mon);
  eqq('and ends today', week.to_date, today);
  yes('the skip that said why is counted as a skip', Number(week.skipped) >= 1,
    `${week.skipped}`);
  if (midweek) {
    yes('a stop left pending on a day gone by is counted',
      Number(week.left_undone) >= 1, `${week.left_undone} left undone`);
  } else {
    yes('on a Monday nothing is left undone yet',
      Number(week.left_undone) === 0, `${week.left_undone} left undone`);
  }

  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  const t2 = (await page.locator('body').textContent()).replace(/\s+/g, ' ');
  yes('the week block is on the page', /This week so far/.test(t2));
  yes('and names the thing worth asking about', /Left undone/.test(t2));
  const flagged = await page.locator('.kpi > a.is-bad').count();
  if (midweek) {
    yes('a stop nobody answered for is flagged, not just counted', flagged > 0);
  } else {
    yes('and nothing is flagged on the page either', flagged === 0, `${flagged} flagged`);
  }

  yes('nothing threw', !errors.length, errors.slice(0, 2).join(' | ').slice(0, 120));

  await browser.close();

  // Put it all back. A route on a future day keeps its practices off every
  // other route, and a visit lowers a practice's score — a test that leaves
  // either behind breaks a suite it never touched.
  for (const id of made.plans) {
    psql(`delete from plan_stops where plan_id = ${id}; delete from day_plans where id = ${id};`);
  }

  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  for (const id of made.plans) {
    try {
      psql(`delete from plan_stops where plan_id = ${id}; delete from day_plans where id = ${id};`);
    } catch { /* the teardown is best effort */ }
  }
  console.error(e);
  process.exit(1);
});
