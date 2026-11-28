// Assessing one person: how much, doing what, and what it earned.
//
// The Review tab showed one day at a time and a summary over ninety, which
// is two of the three things a bonus conversation needs and not the one that
// matters most. "65 calls, 43% answered" is a figure; the sixty-five lines
// under it are the evidence, and without them somebody is being judged on a
// percentage. Points lived on their own tab, so a third screen.
//
// So: any period including everything, every encounter listed under the
// figures, filterable and downloadable, and points for the same person over
// the same period beside them.
//
//   node test/review-person.js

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
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(54)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(54)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

// Work spread over more than a year, so "last 90 days" and "everything" are
// different answers — which is the whole point of the control.
function seedWork(caller, rep) {
  const sites = psql('select id from sites where active order by id limit 12').split('\n');
  psql(`delete from calls where user_id = ${caller}; delete from visits where user_id = ${rep};`);

  // Recent calls, inside ninety days.
  let i = 0;
  for (const s of sites.slice(0, 6)) {
    const outcome = i % 2 ? 'reached' : 'no_answer';
    psql(`insert into calls (site_id, user_id, outcome, note, minutes, called_at, direction)
          values (${Number(s)}, ${caller}, '${outcome}',
                  'note ${i}', ${5 + i}, now() - interval '${i + 2} days', 'out')`);
    i += 1;
  }
  // And some from well over a year ago, which only "everything" should reach.
  for (const s of sites.slice(6, 9)) {
    psql(`insert into calls (site_id, user_id, outcome, note, minutes, called_at, direction)
          values (${Number(s)}, ${caller}, 'reached', 'old', 4,
                  now() - interval '400 days', 'out')`);
  }
  // One inbound, which must appear in the log but not inflate the dials.
  psql(`insert into calls (site_id, user_id, outcome, note, called_at, direction)
        values (${Number(sites[0])}, ${caller}, 'reached', 'they rang back',
                now() - interval '1 day', 'in')`);

  // Visits for the rep, one verified and one not.
  psql(`insert into visits (site_id, user_id, status, outcome, checked_in_at,
                            duration_seconds, meters_from_site, contact_name, note)
        values (${Number(sites[0])}, ${rep}, 'complete', 'staff',
                now() - interval '3 days', 1500, 40, 'Marcy', 'dropped brochures'),
               (${Number(sites[1])}, ${rep}, 'complete', 'staff',
                now() - interval '5 days', 300, NULL, 'Dana', 'quick one')`);
  return { recentCalls: 6, oldCalls: 3, inbound: 1, visits: 2 };
}

(async () => {
  const mgr = psql("select email from users where role = 'manager' order by id limit 1");
  const caller = psql1("select id from users where role = 'caller' and active order by id limit 1");
  const rep = psql1("select id from users where role = 'rep' and active order by id limit 1");
  const seeded = seedWork(caller, rep);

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

  // ---- the endpoint, before the screen -----------------------------------
  const api = (q) => page.evaluate(async (qq) => {
    const r = await fetch(`/api/review/log?${qq}`);
    return r.ok ? r.json() : { error: r.status };
  }, q);

  const d90 = await api(`user=${caller}&days=90`);
  const dAll = await api(`user=${caller}&days=all`);
  eqq('ninety days holds the recent calls', (d90.calls || []).length,
    seeded.recentCalls + seeded.inbound);
  eqq('everything reaches back past a year', (dAll.calls || []).length,
    seeded.recentCalls + seeded.oldCalls + seeded.inbound);
  yes('and says it is showing everything', dAll.all === true, String(dAll.all));

  const repLog = await api(`user=${rep}&days=90`);
  eqq('a rep\'s visits are listed', (repLog.visits || []).length, seeded.visits);
  yes('with the length of each', (repLog.visits || []).every((v) => v.duration_seconds != null));
  yes('and whether it was at the address',
    (repLog.visits || []).some((v) => v.meters_from_site != null)
      && (repLog.visits || []).some((v) => v.meters_from_site == null));

  // One day, which is a day and not the last 24 hours.
  //
  // In business time, because that is the day the server files a visit under.
  // The seeded visit is three days back from now; read in UTC that lands on
  // the following date once it is past seven in the evening Eastern, and the
  // day asked for is then a day with nothing in it.
  const day = psql1("select to_char((now() - interval '3 days')"
    + " at time zone 'America/New_York', 'YYYY-MM-DD')");
  const oneDay = await api(`user=${rep}&day=${day}`);
  eqq('a single day shows that day', (oneDay.visits || []).length, 1);
  eqq('and says which', oneDay.day, day);

  // ---- the screen --------------------------------------------------------
  await page.goto(`${BASE}/review`, { waitUntil: 'networkidle' });
  // The person view is a tab; the controls inside it are hidden until it is
  // the one on screen.
  await page.click('button[data-view="person"]');
  await page.waitForSelector('#pnWho', { state: 'visible', timeout: 20000 });
  await page.waitForTimeout(1200);
  await page.selectOption('#pnMode', 'over');
  await page.selectOption('#pnWho', String(caller));
  await page.waitForTimeout(2500);

  const opts = await page.locator('#pnDays option').evaluateAll((o) => o.map((x) => x.value));
  yes('the period control offers everything', opts.includes('all'), opts.join(','));
  yes('and a week', opts.includes('7'));

  let log = await page.locator('#tlLog').textContent();
  yes('the encounters are listed under the figures', /Every encounter/.test(log),
    log.replace(/\s+/g, ' ').slice(0, 70));
  eqq('one row per encounter', await page.locator('#tlLog .lrow').count(),
    seeded.recentCalls + seeded.inbound);
  yes('an inbound call is marked as one', /they rang us/.test(log));

  // Switching the period changes both halves.
  await page.selectOption('#pnDays', 'all');
  await page.waitForTimeout(2500);
  eqq('picking everything widens the log', await page.locator('#tlLog .lrow').count(),
    seeded.recentCalls + seeded.oldCalls + seeded.inbound);

  // Filtering.
  const filter = page.locator('#logFilter');
  yes('the log can be filtered', await filter.count() > 0);
  if (await filter.count()) {
    await filter.selectOption('no_answer');
    await page.waitForTimeout(1200);
    const n = await page.locator('#tlLog .lrow').count();
    yes('filtering narrows it', n > 0 && n < seeded.recentCalls + seeded.oldCalls,
      `${n} rows`);
    await filter.selectOption('');
    await page.waitForTimeout(1200);
  }

  // The CSV, which is how the evidence leaves the screen.
  const csv = await page.evaluate(async (id) => {
    const r = await fetch(`/api/review/log.csv?user=${id}&days=all`);
    return { status: r.status, type: r.headers.get('content-type'), body: await r.text() };
  }, caller);
  eqq('the CSV downloads', csv.status, 200);
  yes('as a CSV', /text\/csv/.test(csv.type || ''), csv.type);
  eqq('with a header and a line per encounter',
    csv.body.trim().split('\n').length,
    seeded.recentCalls + seeded.oldCalls + seeded.inbound + 1);
  yes('and names the practice', /Practice/.test(csv.body.split('\n')[0]));

  // ---- points, where the person is ---------------------------------------
  const slot = page.locator('[data-slot="review.person"]');
  yes('the review leaves room for points', await slot.count() === 1);
  const pointsOn = await page.evaluate(async () => {
    const r = await fetch('/api/points/me');
    return r.status === 200;
  });
  if (pointsOn) {
    // Whoever the picker actually offers. It lists people with work behind
    // them, which is not necessarily every active user.
    const who = await page.locator('#pnWho option').evaluateAll(
      (os) => os.map((o) => o.value).filter(Boolean)
    );
    await page.selectOption('#pnWho', who.includes(String(rep)) ? String(rep) : who[0]);
    await page.waitForTimeout(3000);
    const txt = (await slot.textContent()).replace(/\s+/g, ' ');
    yes('and fills it when the add-on is on', /Points/.test(txt), txt.slice(0, 70));
    yes('with a total for the period', /In this period/.test(txt));
  } else {
    ok('points add-on is off in this run');
  }

  yes('no console errors', page.__errors.length === 0, page.__errors.slice(0, 2).join(' | '));

  await browser.close();
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
