// The manager's map: what it draws, and what it refuses to say.
//
// Two things went wrong on the same screen.
//
// A caller's day comes back from /api/timeline as a different shape —
// kind 'calls', no stops, no base, because a caller does not drive anywhere.
// The map drew it as if it were a route and read straight through the base
// that was never sent, so focusing a caller threw "undefined is not an object
// (evaluating 't.base.lat')" and put that sentence in front of the manager.
//
// And rep_positions holds one row per person, updated in place and never
// cleared, so somebody who was out last Tuesday still had a row. The panel
// read it as a live position: "Sam Rep idle · 9946 min ago" — a week —
// beside a pin in a car park nobody was standing in.
//
//   node test/map-panel.js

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
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(52)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(52)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

async function openMap(page) {
  await page.goto(`${BASE}/map`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#mapPanel', { timeout: 20000 });
  await page.waitForTimeout(2500);
}

(async () => {
  const mgr = psql("select email from users where role = 'manager' order by id limit 1");
  const rep = psql1("select id from users where role = 'rep' and active order by id limit 1");
  const caller = psql1("select id from users where role = 'caller' and active order by id limit 1");
  const today = psql1("select (now() at time zone 'America/New_York')::date");
  const zone = psql1('select id from zones order by id limit 1');

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1512, height: 950 } });
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', mgr);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });

  // ---- a week-old position is not somebody who is out ---------------------
  psql(`delete from rep_positions;
        insert into rep_positions (user_id, lat, lng, updated_at)
        values (${rep}, 39.32, -84.41, now() - interval '7 days')`);
  psql(`delete from plan_stops where plan_id in (select id from day_plans);
        delete from day_plans;`);

  await openMap(page);
  let panel = (await page.locator('#mapPanel').textContent()).replace(/\s+/g, ' ');
  yes('a week-old position is not shown as out', !/idle/.test(panel), panel.slice(0, 70));
  yes('and it never reports thousands of minutes', !/\d{4,} min/.test(panel));
  yes('with nobody out, it says so', /Nobody is out today/.test(panel), panel.slice(0, 60));

  // ---- somebody actually out ---------------------------------------------
  const plan = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                      values (${rep}, '${today}', ${zone}, ${rep}) returning id`);
  psql(`insert into plan_stops (plan_id, site_id, seq, status)
        select ${plan}, id, row_number() over (order by id),
               case when row_number() over (order by id) = 1 then 'done' else 'pending' end
          from (select id from sites where active and lat is not null order by id limit 4) s`);
  psql(`update rep_positions set updated_at = now() - interval '3 minutes' where user_id = ${rep}`);

  await openMap(page);
  panel = (await page.locator('#mapPanel').textContent()).replace(/\s+/g, ' ');
  yes('a rep who is out today shows up', /1\/4/.test(panel), panel.slice(0, 80));
  yes('and the age reads in minutes', !/\d{3,} min/.test(panel));

  // ---- a finished day is not idleness ------------------------------------
  psql(`update plan_stops set status = 'done' where plan_id = ${plan}`);
  // Stale enough to read as idle were it not for the finished day — the
  // freshness window is five minutes — but never earlier than this morning.
  // A flat "40 minutes ago" run at ten past midnight is yesterday, and the
  // map only shows today, so the rep vanished from the panel and the test
  // failed for the clock rather than for the thing it is about.
  psql(`update rep_positions
           set updated_at = GREATEST(
                 now() - interval '40 minutes',
                 date_trunc('day', now() AT TIME ZONE 'America/New_York')
                   AT TIME ZONE 'America/New_York' + interval '1 minute')
         where user_id = ${rep}`);
  await openMap(page);
  panel = (await page.locator('#mapPanel').textContent()).replace(/\s+/g, ' ');
  yes('a finished route reads as done, not idle',
    /done, heading back/.test(panel) && !/idle/.test(panel), panel.slice(0, 80));

  // ---- focusing a caller does not throw ----------------------------------
  // The crash itself. A caller gets a day with no base; before the fix,
  // drawing it put a JavaScript error on the manager's screen.
  if (caller) {
    psql(`delete from calls where user_id = ${caller};
          insert into calls (site_id, user_id, outcome, note, called_at, direction)
          select id, ${caller}, 'reached', 'test', now() - interval '20 minutes', 'out'
            from sites where active order by id limit 1`);
    psql(`insert into rep_positions (user_id, lat, lng, updated_at)
          values (${caller}, 39.30, -84.38, now() - interval '5 minutes')
          on conflict (user_id) do update set updated_at = excluded.updated_at`);
    await openMap(page);
    const before = page.__errors.length;
    // The browser's own count is not enough on its own: the click handler
    // catches what the drawing throws and turns it into a toast, and the
    // toast no longer repeats a programmer's sentence. So check the place
    // the fault would actually be recorded.
    const loggedBefore = psql1('select count(*) from error_log');
    const chip = page.locator(`#mapPanel [data-focus="${caller}"]`);
    if (await chip.count()) {
      await chip.click();
      await page.waitForTimeout(2500);
      eqq('focusing a caller throws nothing', page.__errors.length - before, 0);
      eqq('and logs no fault',
        Number(psql1('select count(*) from error_log')) - Number(loggedBefore), 0);
      const toast = await page.evaluate(() => {
        const t = document.getElementById('toast');
        return t && !t.hidden ? t.textContent : '';
      });
      yes('and puts no error sentence on screen', !/undefined is not|base\.lat/.test(toast),
        toast.slice(0, 60));
    } else {
      ok('no caller on the map panel to focus');
    }
  }

  // ---- a programmer's error never reaches the toast ----------------------
  const shown = await page.evaluate(() => {
    toast("undefined is not an object (evaluating 't.base.lat')");
    const t = document.getElementById('toast');
    return t ? t.textContent : '';
  });
  yes('a raw JavaScript error is not shown to anybody',
    !/undefined is not|base\.lat/.test(shown), shown.slice(0, 60));
  yes('it says something a person can act on', /did not load|trying again/i.test(shown), shown);

  const stillReal = await page.evaluate(() => {
    toast('That practice has no phone number.');
    const t = document.getElementById('toast');
    return t ? t.textContent : '';
  });
  eqq('and a real message still gets through', stillReal, 'That practice has no phone number.');

  yes('no console errors across the whole run', page.__errors.length === 0,
    page.__errors.slice(0, 2).join(' | '));

  // Clear up after itself, not just before itself.
  //
  // This suite builds a route for today's date and used to leave it there.
  // One practice can only be on one route, and a rep can only have one plan
  // per day, so the next suite that wants either died on a duplicate key with
  // a message pointing at itself. Tidying at the start only helps the suite
  // doing the tidying.
  psql(`delete from plan_stops where plan_id in (select id from day_plans);
        delete from day_plans;`);

  await browser.close();
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
