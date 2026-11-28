// A practice, as a rep standing outside it needs it.
//
// The panel used to lead with tier and prescriber counts. Both true, and
// neither is what anybody opens a practice record to find out thirty
// seconds before walking in — which is who to ask for, when they are next
// due, and what happened last time.
//
// The piece worth testing is the history. A referral, a visit and a call
// live in three tables and are one story; read as three lists, working out
// which call produced which visit is done by eye. So they are merged,
// dated, newest first, and a referral says it was credited to the visit
// before it.
//
//   node test/practice-record.js
//   SHOTS=/tmp/shots node test/practice-record.js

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
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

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
  const site = psql1(`select id from sites where active and lat is not null
                       order by id limit 1`);

  psql(`update sites set tier = 'A', best_window = 'Mornings, not 12-1',
          phone = '5135550100', cadence_days = 30,
          intel_verified_at = now() - interval '9 days',
          therapy_mix = '{"neuro":{"providers":6},"ig":{"providers":2}}'::jsonb
        where id = ${site}`);
  psql(`delete from site_contacts where site_id = ${site}`);
  psql(`insert into site_contacts (site_id, name, role, phone, routes_referrals)
        values (${site}, 'Dana Reyes', 'coordinator', '5135550144', true)`);

  // Three things that happened, in three tables, out of order.
  psql(`delete from referrals where site_id = ${site};
        delete from visits where site_id = ${site};
        delete from calls where site_id = ${site};`);
  const visit = psql1(
    `insert into visits (site_id, user_id, status, outcome, checked_in_at,
                         duration_seconds, meters_from_site, met_who, met_name,
                         went, next_step, debrief)
     values (${site}, ${rep}, 'complete', 'coordinator', now() - interval '13 days',
             1620, 40, 'coordinator', 'Dana', 'good', 'revisit',
             '{"how_it_went":"Well"}'::jsonb) returning id`);
  // A date the rep set at the end of that visit, which beats the cadence.
  psql(`update visits set next_visit_due = current_date + 14 where id = ${visit}`);
  // An older one, logged before the 2.0 form existed.
  psql(`insert into visits (site_id, user_id, status, outcome, checked_in_at,
                            duration_seconds, meters_from_site, contact_name, debrief)
        values (${site}, ${rep}, 'complete', 'staff', now() - interval '47 days',
                900, 40, 'the front desk', '{"how_it_went":"Mixed"}'::jsonb)`);
  psql(`insert into calls (site_id, user_id, called_at, outcome, spoke_with)
        values (${site}, ${rep}, now() - interval '20 days', 'reached', 'Dana')`);
  psql(`insert into referrals (site_id, received_date, status, therapy,
                               attributed_kind, attributed_visit_id, attributed_user_id)
        values (${site}, current_date - 6, 'received', 'IG', 'visit', ${visit}, ${rep})`);

  // A stop, so the rep can open the practice from their own route.
  psql(`delete from plan_stops where plan_id in (select id from day_plans where user_id = ${rep});
        delete from day_plans where user_id = ${rep};`);
  const plan = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                      values (${rep}, '${today}', ${zone}, 1) returning id`);
  psql(`insert into plan_stops (plan_id, site_id, seq, status)
        values (${plan}, ${site}, 1, 'pending')`);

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
  await page.waitForSelector('.stoprow', { timeout: 15000 });
  await page.locator('.stoprow').first().click();
  await page.waitForSelector('.pblock', { timeout: 10000 });
  await page.waitForTimeout(600);

  const text = (await page.locator('#sheet').textContent()).replace(/\s+/g, ' ');

  // ---- the header --------------------------------------------------------
  yes('the tier is a badge, not a statistic', /A tier/.test(text), text.slice(0, 60));
  yes('and the lines this practice prescribes are named',
    /Lines: .*neurology/i.test(text), (text.match(/Lines: [^·]*/) || [''])[0]);

  // ---- who to see --------------------------------------------------------
  const who = (await page.locator('.pblock').nth(0).textContent()).replace(/\s+/g, ' ');
  yes('who to see comes first', /Who to see/i.test(who), who.slice(0, 40));
  yes('with the person who routes referrals', /Dana Reyes, coordinator/.test(who));
  yes('their direct line, tappable',
    (await page.locator('.pblock a[href="tel:5135550144"]').count()) === 1);
  yes('and when to turn up', /Mornings, not 12-1/.test(who));

  // ---- next --------------------------------------------------------------
  const next = (await page.locator('.pblock').nth(1).textContent()).replace(/\s+/g, ' ');
  yes('then what happens next', /Next/.test(next) && /Next visit/.test(next),
    next.slice(0, 60));
  yes('including how long since anybody came', /days ago/.test(next));

  // ---- the history -------------------------------------------------------
  const rows = page.locator('.phist li');
  const n = await rows.count();
  yes('the history merges all three tables', n === 4, `${n} rows`);
  const first = (await rows.nth(0).textContent()).replace(/\s+/g, ' ');
  yes('newest first, and that is the referral', /Referral received/.test(first), first);
  yes('which says it was credited to the visit before it',
    /credited to the visit before it/.test(first));
  const all = (await page.locator('.phist').textContent()).replace(/\s+/g, ' ');
  yes('the 2.0 visit says what actually happened',
    /Visit · met Dana · 27 min · good/.test(all), all.slice(0, 120));
  yes('a visit from before the new form says so rather than guessing',
    /old form/.test(all));
  yes('and the call is in there in its own place', /Call · /.test(all));

  if (SHOTS) {
    // openSheet focuses the first control in the sheet, which scrolls the
    // three blocks this file is about off the top of it.
    await page.evaluate(() => { document.getElementById('sheet').scrollTop = 0; });
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${SHOTS}/rep-practice-record.png` });
  }

  yes('no console errors', page.__errors.length === 0, page.__errors.slice(0, 2).join(' | '));

  await browser.close();

  // The visits this file invented are gone. A practice with a recent
  // visit scores lower and drops out of routes, and the suite that picks
  // practices by id — several do — then fails somewhere else entirely.
  psql(`delete from referrals where site_id = ${site};
        delete from visits where site_id = ${site};
        delete from calls where site_id = ${site};
        delete from plan_stops where plan_id = ${plan};
        delete from day_plans where id = ${plan};`);
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
