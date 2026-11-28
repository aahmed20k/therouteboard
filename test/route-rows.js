// The day, as five rows on a phone.
//
// A route screen is read at arm's length in a car, so each row has to answer
// one question and then get out of the way. The rules this checks:
//
//   A finished stop collapses. No address, no pitch, no buttons — just
//   whether it counted and how long it took. "Logged" used to be the only
//   thing a finished stop said, and a four-minute stop in a car park said
//   exactly the same as half an hour with the prescriber.
//
//   An hour somebody agreed to is on the row. A rep reordering their day
//   around traffic has to be able to see which stop they cannot move.
//
//   A stop carried over from a day that missed it says so, and says when.
//   Otherwise it is an ordinary stop that happens to be scored oddly.
//
//   A practice no caller has reached says so. Walking in asking for the
//   referral coordinator by name, at a practice where nobody has established
//   that there is one, is how a scouting visit goes wrong.
//
//   node test/route-rows.js
//   SHOTS=/tmp/shots node test/route-rows.js    and leave a picture behind

const { chromium } = require('playwright');
const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const SHOTS = process.env.SHOTS || '';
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

(async () => {
  const rep = psql1("select id from users where role='rep' and active order by id limit 1");
  const email = psql1("select email from users where role='rep' and active order by id limit 1");
  const today = psql1("select (now() at time zone 'America/New_York')::date::text");
  const zone = psql1('select id from zones order by id limit 1');
  const sites = psql(`select id from sites where active and lat is not null
                       order by id limit 5`).split('\n').map(Number);

  psql(`delete from visits where user_id = ${rep};
        delete from plan_stops where plan_id in (select id from day_plans where user_id = ${rep});
        delete from day_plans where user_id = ${rep};`);
  const plan = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                      values (${rep}, '${today}', ${zone}, 1) returning id`);

  // 1 done and verified, 2 done but four minutes, 3 booked for half ten,
  // 4 carried over from a day that missed it, 5 nobody has ever rung.
  const stop = [];
  for (let i = 0; i < 5; i++) {
    stop.push(Number(psql1(
      `insert into plan_stops (plan_id, site_id, seq, status)
       values (${plan}, ${sites[i]}, ${i + 1}, '${i < 2 ? 'done' : 'pending'}')
       returning id`)));
  }
  psql(`update plan_stops set anchor_at = '10:30' where id = ${stop[2]}`);
  psql(`update plan_stops set carried_over = true, carried_from = date '${today}' - 6
         where id = ${stop[3]}`);
  // A practice the callers have worked, and one they have not.
  psql(`update sites set referral_contact = 'Dana', intel_verified_at = now() - interval '9 days'
         where id in (${sites[0]}, ${sites[1]}, ${sites[2]}, ${sites[3]})`);
  psql(`update sites set referral_contact = null, intel_verified_at = null
         where id = ${sites[4]}`);
  psql(`update sites set tier = 'A' where id = ${sites[3]}`);

  // The two finished stops, as the visits that finished them: one inside the
  // fence for twenty-two minutes, one four minutes in the car park.
  psql(`insert into visits (site_id, user_id, plan_id, stop_id, status, outcome,
                            checked_in_at, started_at, ended_at,
                            duration_seconds, meters_from_site, debrief)
        values (${sites[0]}, ${rep}, ${plan}, ${stop[0]}, 'complete', 'coordinator',
                now() - interval '3 hours', now() - interval '3 hours',
                now() - interval '158 minutes', 1320, 40, '{"how_it_went":"Well"}'::jsonb),
               (${sites[1]}, ${rep}, ${plan}, ${stop[1]}, 'complete', 'staff',
                now() - interval '2 hours', now() - interval '2 hours',
                now() - interval '116 minutes', 240, 60, '{"how_it_went":"Mixed"}'::jsonb)`);

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 900 } });
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  await page.goto(`${BASE}/route`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.stop', { timeout: 15000 });
  await page.waitForTimeout(1200);

  const rows = page.locator('.stop');
  eqq('five stops on the day', await rows.count(), 5);

  const text = async (i) =>
    (await rows.nth(i).textContent()).replace(/\s+/g, ' ').trim();

  // ---- a finished stop ---------------------------------------------------
  {
    const t = await text(0);
    yes('a verified stop says so, with the time inside', /Verified · 22 min/.test(t), t.slice(0, 60));
    eqq('and offers no buttons', await rows.nth(0).locator('.card-actions').count(), 0);
    eqq('and drops the pitch line', await rows.nth(0).locator('.opp').count(), 0);
    yes('and does not still say "Logged"', !/Logged/.test(t));
  }
  {
    const t = await text(1);
    yes('four minutes inside is not a verified visit', !/Verified/.test(t), t.slice(0, 70));
    yes('and the row says why it does not count', /too short to count/.test(t), t.slice(0, 70));
  }

  // ---- stops still to do -------------------------------------------------
  {
    const t = await text(2);
    yes('a booked hour is on the row', /Booked 10:30/.test(t), t.slice(0, 60));
    eqq('and the stop is still actionable',
      await rows.nth(2).locator('[data-go]').count(), 1);
  }
  {
    const t = await text(3);
    yes('a carried stop says it was carried', /Priority · carried over/.test(t), t.slice(0, 70));
    yes('and when it was missed, and what tier', /Missed .* · A tier/.test(t), t.slice(0, 90));
  }
  {
    const t = await text(4);
    yes('a practice no caller has reached says so',
      /Not reached by a caller — scouting visit/.test(t), t.slice(0, 80));
  }

  if (SHOTS) await page.screenshot({ path: `${SHOTS}/rep-route-list.png`, fullPage: true });

  // ---- the end of the day ------------------------------------------------
  //
  // With every stop finished the screen used to read "Stop 5 of 5" with the
  // bar at 80% and offer the next stop, which is the app telling a rep who
  // has finished that they have not. Fix-list item 13.
  psql(`update plan_stops set status = 'done' where plan_id = ${plan}`);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.stop', { timeout: 15000 });
  await page.waitForTimeout(1200);
  const end = (await page.locator('#body').textContent()).replace(/\s+/g, ' ');
  yes('a finished day says so', /All stops done/.test(end), end.slice(0, 60));
  yes('and says where to go', /Head back to/.test(end), end.slice(0, 90));
  yes('rather than offering another stop', !/Up next/.test(end));
  const width = await page.locator('.prog .bar i').evaluate((e) => e.style.width);
  eqq('with the bar full', width, '100%');
  yes('no stop still offers "Drive here"',
    (await page.locator('[data-go]').count()) === 0);

  yes('no console errors', page.__errors.length === 0, page.__errors.slice(0, 2).join(' | '));

  await browser.close();

  // The visits and the day go back, so the practices this file used keep
  // the scores the next suite expects of them.
  psql(`delete from visits where plan_id = ${plan};
        delete from plan_stops where plan_id = ${plan};
        delete from day_plans where id = ${plan};`);
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
