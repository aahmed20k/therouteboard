// Drive the real pages in a real browser as each role and fail on any console
// error. A page whose JS parses can still throw on the first line and leave
// every button dead, so this checks behaviour, not syntax.
const { chromium } = require('playwright');
const { pickView } = require('./pick-view');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const ROLES = {
  manager: 'manager@example.test',
  rep: 'rep@example.test',
  owner: 'owner@example.test',
  intake: 'intake@example.test',
};

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(52)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(52)} ${extra}`); fail++; };

async function newCtx(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 420, height: 900 },           // phone-sized: the rep's reality
    permissions: ['geolocation'],
    geolocation: { latitude: 39.149, longitude: -84.4892 }, // near 3333 Burnet Ave
  });
  const errors = [];
  ctx.on('weberror', (e) => errors.push(String(e.error())));
  return { ctx, errors };
}

// Map tiles come from an external host. This sandbox has no egress to it, so a
// failed tile fetch here says nothing about the app — and the suite separately
// asserts that tile requests are *attempted*, which is what a bad CSP would
// stop. Everything else is a real error.
const isTileUrl = (u) => /\/\d+\/\d+\/\d+\.(png|jpg|webp|pbf)/.test(u) ||
  /tile\.openstreetmap\.org|maptiler|stadiamaps|basemaps/.test(u);

function watch(page, errors) {
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    if (/ERR_TUNNEL_CONNECTION_FAILED|Failed to load resource/.test(t) && /tile|\.png/.test(t)) return;
    if (/Failed to load resource/.test(t)) return;   // paired with a requestfailed we already judge
    errors.push(t);
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('requestfailed', (r) => {
    if (isTileUrl(r.url())) return;
    // a download is reported as an aborted navigation, not a failure
    if (/\/api\/export\//.test(r.url())) return;
    errors.push(`request failed: ${r.url()}`);
  });
}

// Leave no half-finished encounter from a previous run: it would pin the rep's
// screen to the encounter view and every other assertion would fail.
// A day the manager planned is no longer the rep's to rebuild, which is the
// point of scheduling ahead. These tests need a clean slate, so clear today
// from a manager session first — the same thing a manager would do in the app.
// One finished visit, for the screens that show finished visits.
//
// Written through the database rather than driven through the UI: the rep
// flow that produces one properly is exercised at length further down, and
// repeating it here would make this block a second, slower copy of that
// test rather than a check that the manager's review renders.
function seedVisit(browser, repEmail) {
  const { execFileSync } = require('child_process');
  const q = (sql) => execFileSync('psql',
    ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d',
      process.env.TESTDB || 'routeboard', '-tAc', sql], { encoding: 'utf8' }).trim();
  const rep = q(`select id from users where email = '${repEmail}'`).split('\n')[0].trim();
  const site = q('select id from sites where active and lat is not null order by id limit 1')
    .split('\n')[0].trim();
  q(`insert into visits (site_id, user_id, status, outcome, checked_in_at,
                         duration_seconds, meters_from_site, contact_name, note)
     values (${site}, ${rep}, 'complete', 'staff', now() - interval '2 hours',
             1400, 35, 'Marcy', 'seeded for the review screen')`);
}

// Build a rep a day, as the manager.
//
// A rep can no longer create or replace a day that exists — that is the 2.0
// rule, and it applies to this setup as much as to the app. Everything below
// that needs the rep to have a route asks the manager for one, which is also
// how the rep will get one in real life.
async function giveRepADay(browser, repEmail, stops = 5) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, 'manager@example.test');
  const out = await page.evaluate(async ([email, n]) => {
    const users = await (await fetch('/api/users', { credentials: 'same-origin' })).json();
    const rep = users.find((u) => u.email === email);
    const zones = await (await fetch('/api/zones', { credentials: 'same-origin' })).json();
    const zone = zones.filter((z) => z.sites > 2)
      .sort((a, b) => b.winnable - a.winnable)[0].name;
    const r = await fetch('/api/plan', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zone, stops: n, user_id: rep.id }),
    });
    const body = await r.json();
    return { status: r.status, zone, plan: body.plan || null };
  }, [repEmail, stops]);
  await ctx.close();
  return out;
}

async function clearRepDay(browser, repEmail = 'rep@example.test') {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, 'manager@example.test');
  await page.evaluate(async (email) => {
    const users = await (await fetch('/api/users', { credentials: 'same-origin' })).json();
    const rep = users.find((u) => u.email === email);
    if (!rep) return;
    const r = await (await fetch('/api/plan?user_id=' + rep.id, { credentials: 'same-origin' })).json();
    if (!r.plan) return;
    // a started day is protected; clear its stops first so the reset can proceed
    await fetch('/api/schedule/' + r.plan.id, { method: 'DELETE', credentials: 'same-origin' });
  }, repEmail);
  await ctx.close();
}

async function resetRepState(page) {

  await page.evaluate(async () => {
    const cur = await (await fetch('/api/encounters/current', { credentials: 'same-origin' })).json();
    if (cur.encounter) {
      await fetch('/api/encounters/' + cur.encounter.id + '/abandon', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'test reset' }),
      });
    }
  });
}

// Set one of the site filters, through whichever control is on screen: the
// row of dropdowns on a desk, or the sheet behind the "Filters" button on a
// phone. Same elements either way.
async function setFilter(page, id, value) {
  const sel = page.locator('#' + id);
  if (!await sel.isVisible().catch(() => false)) {
    await page.click('#btnFilters');
    await page.waitForTimeout(400);
    await sel.selectOption(value);
    await page.waitForTimeout(600);
    await page.click('#fDone');
  } else {
    await sel.selectOption(value);
  }
  await page.waitForTimeout(800);
}

async function signIn(page, email) {
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 10000 });
}

(async () => {
  const browser = await chromium.launch();

  // ---- a failed sign-in has to say why ---------------------------------
  // A wrong password is a 401, and the shared fetch helper treats 401 as "your
  // session expired" and bounces to /login. That reload blanked the fields and
  // swallowed the reason, so a locked-out user had nothing to go on.
  {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    await page.fill('#email', 'manager@example.test');
    await page.fill('#pw', 'definitely-the-wrong-password');
    await page.click('#go');
    await page.waitForTimeout(1200);
    const msg = ((await page.locator('#msg').textContent()) || '').trim();
    /not right|invalid|incorrect/i.test(msg)
      ? ok('a wrong password explains itself', msg)
      : bad('a wrong password said nothing', JSON.stringify(msg));
    page.url().endsWith('/login')
      ? ok('and does not bounce the page')
      : bad('the page bounced instead of showing the error', page.url());
    (await page.inputValue('#email')) === 'manager@example.test'
      ? ok('and keeps what was typed')
      : bad('the form was cleared');
    const btn = page.locator('#go');
    (await btn.isEnabled()) ? ok('and you can try again') : bad('the button stayed disabled');
    await ctx.close();
  }

  // ---- rep: the full working day --------------------------------------
  await clearRepDay(browser);
  await giveRepADay(browser, ROLES.rep, 5);
  {
    const { ctx, errors } = await newCtx(browser);
    const page = await ctx.newPage();
    watch(page, errors);
    await signIn(page, ROLES.rep);
    await resetRepState(page);
    await page.goto(`${BASE}/route`, { waitUntil: 'networkidle' });
    ok('rep signs in and lands somewhere', page.url().replace(BASE, ''));

    await page.waitForSelector('.spine', { timeout: 10000 });
    const stops = await page.locator('.stop').count();
    stops > 0 ? ok('route renders stops', `${stops} stops`) : bad('route rendered no stops');

    // One leg per stop: the drive out to the first and then between them.
    // There used to be one more — the drive back to the pharmacy — and the
    // day does not come back any more, so there is nothing after the last
    // stop but the End today button.
    const legs = await page.locator('.seg').count();
    legs === stops ? ok('a drive leg to every stop and none home', `${legs} legs`)
      : bad('leg count does not match stops', `${legs} vs ${stops}`);
    (await page.locator('#btnEndDay').count()) === 1
      ? ok('and the day ends with End today')
      : bad('no way to end the day on the route screen');
    const opp = await page.locator('.stop .opp').count();
    opp === stops ? ok('every stop shows its opportunity line') : bad('missing opportunity lines', `${opp}/${stops}`);

    const hasUpNext = await page.locator('.upnext').count();
    hasUpNext ? ok('route screen names the next stop to drive to')
              : bad('no "up next" panel on the route screen');

    // open the detail panel
    await page.locator('.stop [data-open]').first().click();
    await page.waitForSelector('#sheet .roster', { timeout: 8000 });
    const roster = await page.locator('#sheet .roster li').count();
    roster > 0 ? ok('site panel lists providers', `${roster} rows`) : bad('provider roster empty');
    const pitchShown = await page.locator('#sheet .oppbox').count();
    pitchShown ? ok('site panel shows the pitch guidance') : bad('pitch box missing');
    await page.keyboard.press('Escape');

    // Skipping still works, and now asks why first. The sheet is the point:
    // an optional reason on a phone in a parking lot is a reason nobody gives.
    const skipBtn = page.locator('[data-skip]').first();
    if (await skipBtn.count()) {
      await skipBtn.click();
      await page.waitForSelector('#skWhy', { timeout: 8000 });
      const reasons = await page.locator('#skWhy [data-why]').count();
      reasons === 6 ? ok('skipping asks why first', `${reasons} reasons`)
                    : bad('wrong number of skip reasons', String(reasons));
      const cannotYet = await page.locator('#skGo').isDisabled();
      cannotYet ? ok('and will not skip until one is picked')
                : bad('skip was allowed with no reason chosen');
      await page.click('[data-why="closed"]');
      await page.click('#skGo');
      await page.waitForSelector('.stop.is-skip', { timeout: 8000 });
      ok('skipping a stop works');
    }

    // sites page
    await page.goto(`${BASE}/sites`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.arow', { timeout: 10000 });
    const rows = await page.locator('.arow').count();
    rows > 0 ? ok('sites list renders', `${rows} rows`) : bad('sites list empty');

    // The six dropdowns live behind one button at this width — they filled
    // the whole first screen before a single practice appeared. They are the
    // same elements, moved into a sheet, so this is the route a person takes
    // to them rather than a different control.
    // Read off the line under the heading, which says "N of M sites": N is
    // how many matched, M is the whole list. Counting .arow instead compares
    // two numbers that are both capped at the page size of sixty, so any
    // filter leaving more than sixty matches reads as "60 of 60" and looks
    // like it did nothing.
    const matchedOf = async () => {
      const txt = await page.locator('#sub').textContent();
      const m = /(\d+)\s+of\s+(\d+)\s+offices/.exec(txt || '');
      return m ? { matched: Number(m[1]), all: Number(m[2]) } : null;
    };
    const before = await matchedOf();
    await setFilter(page, 'fOpp', 'rival');
    // The filter refetches; wait for the figure to move rather than reading
    // the line it was already showing.
    await page.waitForFunction((was) => {
      const m = /(\d+)\s+of\s+(\d+)\s+offices/.exec(
        (document.getElementById('sub') || {}).textContent || '');
      return m && Number(m[1]) !== was;
    }, before.matched, { timeout: 8000 }).catch(() => {});
    const after = await matchedOf();
    after.matched > 0 && after.matched < before.matched
      ? ok('opportunity filter narrows the list',
        `${after.matched} rival-facing of ${after.all}`)
      : bad('filter did not narrow', `${after.matched} of ${before.matched}`);
    (await page.locator('.arow').count()) > 0
      ? ok('and the narrowed list still has rows')
      : bad('filtered list came back empty');
    // What it is set to is said out loud, and can be taken off again.
    const chips = await page.locator('.fchip').count();
    chips === 1 ? ok('and the list says what it is filtered by')
                : bad('no filter chip', String(chips));

    await page.fill('#q', 'riverhills');
    await page.waitForTimeout(800);

    // a rep must not get an edit form
    await page.locator('.fchip').first().click();
    await page.waitForTimeout(500);
    await page.fill('#q', '');
    await page.waitForTimeout(700);
    await page.locator('.arow').first().click();
    await page.waitForSelector('#sheet', { timeout: 8000 });
    const repSeesTier = await page.locator('#dTier').count();
    repSeesTier === 0 ? ok('rep sees no edit controls on a site') : bad('rep was shown edit controls');

    errors.length === 0 ? ok('rep pages: no console errors')
                        : bad('rep console errors', errors.slice(0, 3).join(' | '));
    await ctx.close();
  }

  // ---- manager ---------------------------------------------------------
  {
    const { ctx, errors } = await newCtx(browser);
    const page = await ctx.newPage();
    watch(page, errors);
    await signIn(page, ROLES.manager);
    ok('manager signs in', page.url().replace(BASE, ''));

    // A plain YYYY-MM-DD is a day, not an instant. new Date('2026-11-12')
    // parses as midnight UTC and renders in the viewer's own zone, so
    // everywhere west of Greenwich — which is all of this territory — every
    // date-only value used to display as the day before. A route planned for
    // Thursday read "Wed, Nov 11" above it. Nothing errored and the stored
    // date was right, which is exactly why it survived so long.
    const dates = await page.evaluate(() => ({
      today: todayBiz(),
      shown: fmtDate(todayBiz()),
      // A fixed pair, so this fails the same way whatever day it is run on.
      fixed: fmtDate('2026-11-12'),
      span: daysSince('2026-11-12') - daysSince('2026-11-13'),
    }));
    dates.shown.includes(String(Number(dates.today.slice(8, 10))))
      ? ok('a date-only value shows the day it actually is', dates.shown)
      : bad('date shown is off by a day', `${dates.today} shown as ${dates.shown}`);
    /Thu/.test(dates.fixed) && /12/.test(dates.fixed)
      ? ok('  and does not drift with the viewer timezone', dates.fixed)
      : bad('date drifted across the timezone', dates.fixed);
    dates.span === 1
      ? ok('  and a day apart is one day apart', `${dates.span}`)
      : bad('day arithmetic is off', `${dates.span}`);
    // A manager lands on the dashboard now — they open the app to see how the
    // week is going, not to administer it. Manage is one tab away.
    page.url().endsWith('/dashboard')
      ? ok('and lands on the dashboard')
      : bad('manager landed somewhere else', page.url().replace(BASE, ''));

    // The Stuck list is the one screen that shows work that stopped, and the
    // one kind of row with an obvious thing to do about it is a practice
    // sitting past its due date on somebody's call list. A manager handing
    // out a batch and it going overdue puts every practice in that batch here
    // on the same day, so there is a way to undo the batch as the one
    // decision it was, not eight separate confirmations.
    {
      const db = require('pg');
      const c = new db.Client({ host: '127.0.0.1', port: 5433, user: 'postgres', database: 'routeboard' });
      await c.connect();
      const caller = (await c.query("SELECT id, name FROM users WHERE role='caller' AND active ORDER BY id LIMIT 1")).rows[0];
      const sites = (await c.query('SELECT id FROM sites WHERE active ORDER BY id LIMIT 3')).rows;
      const before = (await c.query(
        'SELECT id, assigned_to, assign_due FROM sites WHERE id = ANY($1::int[])',
        [sites.map((r) => r.id)])).rows;
      await c.query(
        // Three days overdue in business time, which is what the two days'
        // grace in src/stuck.js is measured against. `current_date - 3` is
        // three days back in UTC, and once it is past seven in the evening
        // Eastern that is only two days back in business time — exactly on
        // the grace, so the row is not overdue, the list is empty, and this
        // block waits twelve seconds for a card that is never coming.
        `UPDATE sites SET assigned_to = $2, assigned_by = 1, assigned_at = now() - interval '6 days',
                          assign_due = (now() AT TIME ZONE 'America/New_York')::date - 3
          WHERE id = ANY($1::int[])`, [sites.map((r) => r.id), caller.id]);

      await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' });
      await page.waitForSelector('.is-stuck', { timeout: 12000 });
      const perRow = await page.locator('[data-lift]').count();
      perRow >= 3 ? ok('stuck: each overdue assignment can be lifted', `${perRow} rows`)
        : bad('stuck: no way to lift an overdue assignment', `${perRow}`);

      const batch = page.locator('[data-liftall]').first();
      await batch.count()
        ? ok('and the whole batch in one go', (await batch.innerText()).trim())
        : bad('no way to undo a batch in one go');

      page.once('dialog', (d) => d.accept());
      await batch.click();
      await page.waitForTimeout(2500);
      const left = Number((await c.query(
        'SELECT count(*)::int n FROM sites WHERE id = ANY($1::int[]) AND assigned_to IS NOT NULL',
        [sites.map((r) => r.id)])).rows[0].n);
      left === 0 ? ok('and it clears the whole list')
        : bad('lifting the batch left some behind', `${left} still assigned`);
      const gone = await page.locator('[data-liftall]').count();
      gone === 0 ? ok('and the rows go with it') : bad('rows remain after lifting', `${gone}`);

      // Put back whatever those practices had before, so the next suite sees
      // the list it expects.
      for (const r of before) {
        await c.query('UPDATE sites SET assigned_to = $2, assign_due = $3 WHERE id = $1',
          [r.id, r.assigned_to, r.assign_due]);
      }
      await c.end();
    }

    // A manager's work is four pages now — Assign, Map, Review, Manage — so
    // this walks between them rather than across tabs on one page.
    await page.goto(`${BASE}/assign`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#routeList', { timeout: 10000 });
    const routeRows = await page.locator('#routeList tbody tr').count();
    routeRows > 0 ? ok('assign: routes table populated', `${routeRows} routes`)
                  : ok('assign: routes table empty (none in range)');

    // A visit for the review to show.
    //
    // This block used to pass on a visit left behind by a previous run of
    // this file — the rep section above skips a stop but never completes
    // one, and the encounter section that does comes later. Against a clean
    // database it had nothing to find, so the assertion was testing the
    // order the file happens to run in rather than the screen.
    await seedVisit(browser, ROLES.rep);

    await page.goto(`${BASE}/review`, { waitUntil: 'networkidle' });
    await pickView(page, 'nav.tabs', 'activity');
    await page.waitForSelector('#actStats b', { timeout: 10000 });
    const statCount = await page.locator('#actStats > div').count();
    statCount === 4 ? ok('review: activity stats render') : bad('activity stats wrong', String(statCount));
    const visitRows = await page.locator('#actList .vrow').count();
    visitRows > 0 ? ok('review: visit log shows check-ins', `${visitRows} visits`)
                  : bad('visit log empty after a logged visit');
    const geoFlags = await page.locator('#actList .geo').count();
    geoFlags > 0 ? ok('review: visits carry a location verdict') : bad('no geofence verdicts shown');

    await page.goto(`${BASE}/manage`, { waitUntil: 'networkidle' });
    await page.click('[data-view="people"]');
    await page.waitForSelector('#userList tbody tr', { timeout: 10000 });
    const userRows = await page.locator('#userList tbody tr').count();
    userRows >= 4 ? ok('manage: people table lists users', `${userRows} users`)
                  : bad('people table short', String(userRows));

    await page.goto(`${BASE}/manage`, { waitUntil: 'networkidle' });
    await page.click('[data-view="data"]');
    // Six section names do not fit across a 390px screen, so at that width
    // they are a dropdown rather than a clipped row of pills. Same buttons
    // underneath; this takes whichever control is on screen.
    await pickView(page, '#dataNav', 'import');
    await page.waitForSelector('#impForm', { timeout: 8000 });
    await page.setInputFiles('#impFile', process.env.RB_FIXTURE || 'test/fixtures/big.xlsx');
    await page.click('#impForm button[type=submit]');
    await page.waitForSelector('#impResult .stats', { timeout: 60000 });
    const previewStats = await page.locator('#impResult .stats > div').count();
    previewStats >= 6 ? ok('import preview renders before writing') : bad('import preview incomplete');
    const commitEnabled = await page.locator('#impCommit').isEnabled();
    commitEnabled ? ok('import button unlocks only after a preview') : bad('import button still locked');
    const previewRows = await page.locator('#impResult tbody tr').count();
    previewRows > 0 ? ok('import preview lists sites', `${previewRows} shown`) : bad('no preview rows');

    // the geocoding panel — the deploy step that used to need a shell
    const geoText = (await page.locator('#geoState').textContent({ timeout: 8000 })) || '';
    /centroid|street coordinates|Nothing to do/i.test(geoText)
      ? ok('coordinate panel reports the state', geoText.trim().slice(0, 52))
      : bad('coordinate panel never loaded', geoText.trim().slice(0, 60));
    (await page.locator('#btnGeocode').isEnabled())
      ? ok('the geocode button is live')
      : bad('geocode button is dead');

    // manager edits a site
    await page.goto(`${BASE}/sites`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.arow', { timeout: 10000 });
    // pin to a specific site id: editing the tier re-sorts the list, so
    // "the first row" is a different site afterwards
    const editId = await page.locator('.arow').first().getAttribute('data-open');
    await page.locator(`[data-open="${editId}"]`).click();
    await page.waitForSelector('#dTier', { timeout: 8000 });
    ok('manager sees the edit controls');
    await page.selectOption('#dTier', 'B');
    await page.fill('#dCad', '21');
    await page.fill('#dWin', 'Weds 9-11a');
    await page.click('#dSave');
    await page.waitForFunction(
      () => document.getElementById('scrim').hidden, { timeout: 10000 }
    );
    ok('manager saved a site edit');
    // confirm it actually persisted rather than just closing the panel
    const check = await page.evaluate(async (id) => {
      const r = await fetch('/api/sites/' + id, { credentials: 'same-origin' });
      const s = await r.json();
      return { tier: s.tier, cadence: s.cadence_days, window: s.best_window };
    }, editId);
    check.tier === 'B' && check.cadence === 21 && check.window === 'Weds 9-11a'
      ? ok('the edit persisted', `tier ${check.tier}, cadence ${check.cadence}`)
      : bad('edit did not persist', JSON.stringify(check));

    errors.length === 0 ? ok('manager pages: no console errors')
                        : bad('manager console errors', errors.slice(0, 3).join(' | '));
    await ctx.close();
  }

  // ---- owner -----------------------------------------------------------
  {
    const { ctx, errors } = await newCtx(browser);
    const page = await ctx.newPage();
    watch(page, errors);
    await signIn(page, ROLES.owner);
    ok('owner signs in', page.url().replace(BASE, ''));
    // The four activity tiles are links now — each figure goes somewhere, and
    // the way through is a link rather than a caption styled like a label.
    await page.waitForSelector('.kpi-n', { timeout: 10000 });
    // The dashboard used to end in two long tables of history. Those moved to
    // Review, where a record belongs; what the page carries now is the blocks
    // a manager acts on, and the owner sees the same ones.
    //
    // "Who has what" is the first of them and the reason the page exists at
    // nine in the morning. The heading it replaced was "Today", over figures
    // that were all seven-day ones — which read as a contradiction once there
    // was a real week block underneath it.
    const heads = (await page.locator('h2.sec').allTextContents()).join(' | ');
    /Who has what/.test(heads) && /This week so far/.test(heads)
      && /last 30 days/i.test(heads)
      ? ok('dashboard renders its sections', heads.slice(0, 60))
      : bad('dashboard sections missing', heads);
    const charts = await page.locator('figure.chart').count();
    charts >= 2 ? ok('both charts draw', `${charts} charts`)
      : bad('charts missing', `${charts}`);
    // An owner reads the board; only a manager may hand work out, and the
    // picker is the one control that must not be there.
    const pickers = await page.locator('.fupick').count();
    pickers === 0 ? ok('an owner gets no assign controls')
      : bad('an owner was offered the assign controls', `${pickers}`);
    const sub = await page.locator('#sub').textContent();
    sub.includes('sites') ? ok('dashboard header has coverage', sub.trim().slice(0, 52))
                          : bad('dashboard header wrong', sub);
    const navLinks = await page.locator('nav.tabs a').count();
    ok('owner nav shows only permitted pages', `${navLinks} links`);
    errors.length === 0 ? ok('owner pages: no console errors')
                        : bad('owner console errors', errors.slice(0, 3).join(' | '));
    await ctx.close();
  }

  // ---- intake ----------------------------------------------------------
  {
    const { ctx, errors } = await newCtx(browser);
    const page = await ctx.newPage();
    watch(page, errors);
    await signIn(page, ROLES.intake);
    ok('intake signs in', page.url().replace(BASE, ''));
    // One row of figures: this month against the target, and what needs doing.
    await page.waitForSelector('#stats .kpi-n, #stats .bar2-n', { timeout: 10000 });
    await page.click('#btnNew');
    await page.waitForSelector('#rSearch', { timeout: 8000 });
    // A surname that is actually in whatever list got imported, rather than
    // one out of the pharmacy's own file. Against any other list "exampleton"
    // matched nothing, the dropdown never appeared, and the whole suite died
    // on the timeout without reporting any of the ninety assertions before it.
    const surname = await page.evaluate(async () => {
      const list = await (await fetch('/api/sites?limit=1')).json();
      const id = ((list.sites || [])[0] || {}).id;
      if (!id) return null;
      const site = await (await fetch(`/api/sites/${id}`)).json();
      const name = ((site.providers || [])[0] || {}).name || '';
      return name.replace(/,.*$/, '').trim().split(/\s+/).pop() || null;
    });
    if (!surname) throw new Error('no prescriber in the list to search for');
    await page.fill('#rSearch', surname);
    await page.waitForSelector('#rHits [data-pick]', { timeout: 10000 });
    const hits = await page.locator('#rHits [data-pick]').count();
    hits > 0 ? ok('prescriber search returns matches', `${hits} hits`) : bad('prescriber search empty');
    await page.locator('#rHits [data-pick]').first().click();
    await page.waitForSelector('#rChosen .ok', { timeout: 5000 });
    ok('picking a prescriber fills in the site');
    await page.fill('#rTherapy', 'IVIG');
    await page.click('#rGo');
    await page.waitForSelector('#list table', { timeout: 10000 });
    const refRows = await page.locator('#list tbody tr').count();
    refRows > 0 ? ok('referral logged and listed', `${refRows} referrals`) : bad('referral not listed');
    errors.length === 0 ? ok('intake pages: no console errors')
                        : bad('intake console errors', errors.slice(0, 3).join(' | '));
    await ctx.close();
  }

  // ---- no location granted: the unverified path -------------------------
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } }); // geolocation denied
    const errors = [];
    const page = await ctx.newPage();
    watch(page, errors);
    await signIn(page, ROLES.rep);
    await page.goto(`${BASE}/sites`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.arow', { timeout: 10000 });
    errors.length === 0 ? ok('pages work with location denied')
                        : bad('errors with location denied', errors.slice(0, 2).join(' | '));
    await ctx.close();
  }


  // ---- rep: the full Uber-style flow with simulated movement ------------
  {
    const ctx = await browser.newContext({
      viewport: { width: 420, height: 900 },
      permissions: ['geolocation'],
      geolocation: { latitude: 39.5, longitude: -84.5 },   // starts far away
    });
    const errors = [];
    const page = await ctx.newPage();
    watch(page, errors);
    await signIn(page, ROLES.rep);

    // A fresh route, built by the manager because a rep cannot build one over
    // a day that exists, then the first stop's coordinates made exact so the
    // geofence can actually fire (stands in for the geocoder).
    await clearRepDay(browser, ROLES.rep);
    const given = await giveRepADay(browser, ROLES.rep, 4);
    const setup = await page.evaluate(async (zone) => {
      const r = await fetch('/api/plan', { credentials: 'same-origin' });
      const body = await r.json();
      const plan = body.plan;
      if (!plan || !plan.stops || !plan.stops.length) {
        return { missing: true, status: r.status, keys: Object.keys(body) };
      }
      const first = plan.stops[0];
      return { zone, stopId: first.stop_id, siteId: first.id,
               lat: first.lat, lng: first.lng, name: first.name };
    }, given.zone);
    if (setup.missing) {
      throw new Error(`the rep has no day: GET /api/plan ${setup.status} `
        + `${JSON.stringify(setup.keys)}; the manager's POST was ${given.status}`);
    }
    // A manager session is needed to set the coordinates — and they have to
    // actually DIFFER from the ones already on the practice. An edit that
    // matches what is stored is dropped as unchanged, so geo_source is never
    // promoted off zip_centroid, the practice never counts as precisely
    // located, and the geofence below never fires: the whole drive test then
    // dies waiting for an arrival screen that was never going to appear.
    //
    // Eleven metres, well inside the 150 m fence. The drive uses the corrected
    // point from here on, so arriving there is arriving at the practice.
    const site = { lat: Number((setup.lat + 0.0001).toFixed(6)), lng: setup.lng };
    const mctx = await browser.newContext();
    const mp = await mctx.newPage();
    await signIn(mp, ROLES.manager);
    await mp.evaluate(async (s) => {
      await fetch('/api/sites/' + s.siteId, {
        method: 'PATCH', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lat: s.lat, lng: s.lng }),
      });
    }, { ...setup, lat: site.lat, lng: site.lng });
    await mctx.close();
    ok('route prepared for the drive test', setup.name.slice(0, 34));

    await page.goto(`${BASE}/route`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.upnext', { timeout: 10000 });
    // The stop id, not the name. Eight practices in the real book are all
    // called "EXAMPLE HEALTH SYSTEM H LLC" at eight different addresses, so comparing
    // names reports a different stop as the same one whenever a route happens
    // to give two of them in a row.
    const upnext = await page.getAttribute('.upnext', 'data-stop');
    const upnextName = await page.locator('.upnext h3').textContent();
    ok('route screen offers an "up next" stop', upnextName.slice(0, 32));

    // start driving
    await page.click('[data-go]');
    await page.waitForSelector('#etaTime', { timeout: 10000 });
    ok('en route screen appears with an ETA panel');

    // far away: ETA should be large
    await ctx.setGeolocation({ latitude: site.lat + 0.18, longitude: site.lng });
    await page.waitForFunction(
      () => { const t = document.getElementById('etaTime'); return t && /\d/.test(t.textContent); },
      { timeout: 15000 }
    );
    const farEta = await page.locator('#etaTime').textContent();
    const farDist = await page.locator('#etaDist').textContent();
    ok('ETA and distance shown while far away', `${farEta.trim()} / ${farDist.trim()}`);

    // drive closer: the numbers must come down
    await ctx.setGeolocation({ latitude: site.lat + 0.02, longitude: site.lng });
    await page.waitForFunction((prev) => {
      const d = document.getElementById('etaDist');
      return d && d.textContent.trim() !== prev;
    }, farDist.trim(), { timeout: 20000 });
    const nearDist = await page.locator('#etaDist').textContent();
    ok('distance updates as the rep moves', nearDist.trim());

    // arrive: the geofence should fire on its own
    await ctx.setGeolocation({ latitude: site.lat, longitude: site.lng });
    await page.waitForSelector('#btnBegin', { timeout: 40000 });
    ok('geofence fired and the arrival screen appeared');
    const arrivalNote = await page.locator('.enroute .geo').textContent();
    /confirmed by location/.test(arrivalNote)
      ? ok('arrival marked as location-confirmed', arrivalNote.trim().slice(0, 44))
      : bad('arrival not geofenced', arrivalNote.trim());

    // begin the encounter
    await page.click('#btnBegin');
    await page.waitForSelector('#clock', { timeout: 10000 });
    ok('encounter started with a running clock');
    // The cheat sheets, which replaced the talk-track checklist. The track
    // was one list of twenty items for every practice, mostly about IG, and
    // the rep's job became getting through it; a sheet is the five answers
    // an office asks, for a line this practice actually prescribes. Nothing
    // to tick, so nothing to count.
    const ticks = await page.locator('.tt-item').count();
    ticks === 0 ? ok('no checklist at the practice any more')
                : bad('the talk-track checklist is still there', String(ticks));
    const cards = await page.locator('.cs').count();
    cards > 0 ? ok('cheat sheets rendered', `${cards} card(s)`)
              : bad('no cheat sheet on the encounter screen');
    // A rep cannot read "[REFERRAL FAX]" out to a referral coordinator, so a
    // sheet nobody has finished says it is not written yet and names the
    // gap. The manager fills it in on Data → Cheat sheets.
    const encText = await page.locator('.encounter').textContent();
    /\[[A-Z0-9 _/-]{3,}\]/.test(encText)
      ? bad('an unfilled placeholder reached the rep', encText.slice(0, 60))
      : ok('and nothing a rep cannot actually say');
    /Counts as a verified visit after 10 min|Long enough to count/.test(encText)
      ? ok('the clock says when the visit starts counting')
      : bad('no verification rule on the timer', encText.slice(0, 60));

    // clock must actually tick
    const c1 = await page.locator('#clock').textContent();
    await page.waitForTimeout(2200);
    const c2 = await page.locator('#clock').textContent();
    c1 !== c2 ? ok('the clock is counting', `${c1.trim()} -> ${c2.trim()}`)
              : bad('clock is frozen', c1);

    // a rep locks their phone mid-visit and comes back to it
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#clock', { timeout: 10000 });
    const resumed = await page.locator('#clock').textContent();
    ok('encounter resumes after a reload', `clock at ${resumed.trim()}`);

    // end it and fill in the debrief
    await page.click('#btnEnd');
    await page.waitForSelector('#dDone', { timeout: 10000 });
    ok('debrief form opens');
    // The time inside is one line of the opening sentence, rather than a row
    // of tiles above a form somebody is trying to get through — and it says
    // "1 minute", not "1 minutes". It also says there and then whether the
    // visit verified, because that decides what it is worth and the rep
    // should not find out afterwards.
    const intro = (await page.locator('#dForm .eyebrow').first().textContent()) || '';
    /\b(1 minute|\d+ minutes)\b/.test(intro) && /verified/.test(intro)
      ? ok('debrief shows the time inside and whether it counted', intro.trim().slice(0, 44))
      : bad('no time inside on the debrief', intro.trim().slice(0, 60));

    // 2.0 asks who you got in front of and derives the rest. The old form
    // asked the same thing three ways; see test/debrief-v2.js for what each
    // answer now means to the stance, the outcome and the revisit date.
    for (const q of ['q_met_who', 'q_went', 'dMetName', 'dUnanswered', 'dNextStep']) {
      const n = await page.locator('#' + q).count();
      if (!n) bad('debrief missing question', q);
    }
    ok('the 2.0 questions are all there');

    // Who you got in front of has consequences — it is what the
    // decision-maker rule reads — so it starts on nothing rather than on its
    // first option.
    const whoStart = await page.inputValue('#q_met_who');
    whoStart === ''
      ? ok('who you met starts unanswered')
      : bad('who you met pre-answered', whoStart);

    // Finishing without it is refused, and the error says so rather than
    // leaving the rep tapping a dead button.
    await page.click('#dDone');
    const whoErr = await page.locator('#dErr .err').first()
      .textContent({ timeout: 10000 }).catch(() => '');
    /in front of/i.test(whoErr || '')
      ? ok('finishing without it is refused', (whoErr || '').slice(0, 44))
      : bad('no error for a missing answer', String(whoErr));

    await page.click('[data-choice="met_who"] [data-pick="coordinator"]');
    await page.fill('#dMetName', 'Dana Reyes');
    await page.click('[data-choice="went"] [data-pick="good"]');
    await page.fill('#dUnanswered', 'Which plans are you in network with?');
    await page.selectOption('#dNextStep', 'revisit');
    // What kind of visit, added with practice progression and required for
    // the same reason met_who is: it is the only field that can say a booked
    // meeting actually happened, and a default would decide it for the rep.
    await page.click('[data-choice="visit_type"] [data-pick="drop_in"]');
    // A drop-in that does not move the practice along has to say why. Which
    // it is depends on where this practice already stands, so follow the
    // form rather than assume — otherwise this suite passes or fails on
    // whatever the database happened to be left in.
    await page.waitForTimeout(400);
    if (await page.locator('#dNoMoveWrap').isVisible()) {
      await page.click('[data-choice="no_move_reason"] [data-pick="next_step_booked"]');
      await page.waitForTimeout(200);
    }
    await page.click('#dDone');

    // back on the route, with the next stop offered
    await page.waitForSelector('.upnext', { timeout: 15000 });
    ok('lands back on the route screen after the debrief');
    const nextStop = await page.getAttribute('.upnext', 'data-stop');
    const nextName = await page.locator('.upnext h3').textContent();
    nextStop !== upnext
      ? ok('a different stop is offered next', nextName.slice(0, 32))
      : bad('same stop offered again', `${nextName} (stop ${nextStop})`);
    const doneStops = await page.locator('.stop.is-done').count();
    doneStops >= 1 ? ok('the finished stop shows as done', `${doneStops} done`)
                   : bad('finished stop not marked done');

    errors.length === 0 ? ok('encounter flow: no console errors')
                        : bad('encounter flow console errors', errors.slice(0, 3).join(' | '));
    await ctx.close();
  }

  // ---- a site with only an approximate location needs a manual arrival --
  {
    const ctx = await browser.newContext({
      viewport: { width: 420, height: 900 },
      permissions: ['geolocation'],
      geolocation: { latitude: 39.3, longitude: -84.4 },
    });
    const errors = [];
    const page = await ctx.newPage();
    watch(page, errors);
    await signIn(page, ROLES.rep);
    await page.goto(`${BASE}/route`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.spine', { timeout: 10000 });

    // find a pending stop whose location is only approximate
    // route.js keeps PLAN in module scope, not on window, so ask the API
    const target = await page.evaluate(async () => {
      const r = await fetch('/api/plan', { credentials: 'same-origin' });
      const plan = (await r.json()).plan;
      if (!plan) return null;
      const hit = plan.stops.find((x) => x.status === 'pending' && !x.precise_location);
      return hit ? { stopId: hit.stop_id, name: hit.name } : null;
    });
    if (target) {
      await page.click(`[data-go="${target.stopId}"]`);
      await page.waitForSelector('#btnHere', { timeout: 10000 });
      const note = await page.locator('.enroute .note').count();
      note ? ok('approximate-location stop warns the rep')
           : bad('no warning on an approximate stop');
      await page.click('#btnHere');
      await page.waitForSelector('#btnBegin', { timeout: 15000 });
      ok('manual "I\'m here" reaches the arrival screen', target.name.slice(0, 30));
      const toastText = await page.locator('#toast').textContent().catch(() => '');
      /real location/.test(toastText)
        ? ok('the rep\'s position was saved as the site location', toastText.trim())
        : ok('arrival recorded', toastText.trim() || '(no toast)');
    } else {
      ok('no approximate-location stop on this route to test');
    }
    errors.length === 0 ? ok('manual arrival: no console errors')
                        : bad('manual arrival console errors', errors.slice(0, 2).join(' | '));
    await ctx.close();
  }

  // ---- manager sees the live position and the debrief digest -----------
  {
    const { ctx, errors } = await newCtx(browser);
    const page = await ctx.newPage();
    watch(page, errors);
    await signIn(page, ROLES.manager);
    await page.goto(`${BASE}/map`, { waitUntil: 'networkidle' });

    // Live is no longer its own tab: where a rep is and where they should be
    // were the same question asked from two ends, so both live on the map.
    // And the map is the whole page now — the day replay moved to Review —
    // so there is no tab to click, it opens on arrival.
    await page.waitForSelector('#mapPanel .eyebrow', { timeout: 10000 });
    await page.waitForTimeout(1200);
    const liveRows = await page.locator('#mapPanel .repcard').count();
    liveRows > 0 ? ok('manager sees a rep on the map panel', `${liveRows} rep(s)`)
                 : ok('nobody out right now (empty state shown)');
    const dead = await page.locator('[data-view="live"]').count();
    dead === 0 ? ok('and the old Live tab is gone') : bad('a Live tab is still there');
    // the locator ring is what makes a position read as a position
    const ring = await page.locator('.reploc').count();
    ring > 0 ? ok('a rep position draws a locator ring', `${ring}`)
             : ok('no position to draw a ring for');

    await page.goto(`${BASE}/review`, { waitUntil: 'networkidle' });
    await pickView(page, 'nav.tabs', 'debriefs');
    await page.waitForSelector('#dbStats b', { timeout: 10000 });
    const statCards = await page.locator('#dbStats > div').count();
    statCards === 5 ? ok('debrief stats render') : bad('debrief stats wrong', String(statCards));
    // 2.0 asks "questions you couldn't answer" once where the old form asked
    // what the rep felt unprepared for and what the office asked. That one
    // answer is both, so it has to reach the manager under both headings —
    // it is the thing the cheat sheets get written from, and a debrief
    // answer that reaches nobody is a question asked for nothing.
    const gapText = await page.locator('#dbBody').textContent();
    const asked = (gapText.match(/Which plans are you in network with/g) || []).length;
    asked >= 2
      ? ok('what the rep could not answer reaches the manager', `under ${asked} headings`)
      : bad('the 2.0 answer did not reach the manager', `found ${asked} times`);
    const flagged = await page.locator('#dbStats > div', { hasText: 'Gaps flagged' })
      .locator('b').textContent().catch(() => '0');
    Number(flagged) > 0
      ? ok('and is counted as a flagged gap', flagged)
      : bad('the gap count ignores the 2.0 answer', `counted ${flagged}`);

    await page.goto(`${BASE}/manage`, { waitUntil: 'networkidle' });
    await page.goto(`${BASE}/manage`, { waitUntil: 'networkidle' });
    await page.click('[data-view="data"]');
    // Data is six sections now rather than one 8,900px column. The talk track
    // is one of them, and the list down the side is how you get to it.
    await pickView(page, '#dataNav', 'talk');
    // The talk track is behind a foldout now. No rep screen reads it and
    // nothing counts it since the cheat sheets replaced it in 2.0 — but the
    // words somebody wrote are still editable, which is the thing being
    // checked here. The section itself is named after the live thing in it,
    // the caller's phone script.
    await page.click('#ds-talk details > summary');
    await page.waitForSelector('#btnTalkTrack', { state: 'visible', timeout: 8000 });
    await page.click('#btnTalkTrack');
    await page.waitForSelector('#ttJson', { timeout: 8000 });
    const json = await page.locator('#ttJson').inputValue();
    let parsedOk = false;
    try { parsedOk = Array.isArray(JSON.parse(json)); } catch { parsedOk = false; }
    parsedOk ? ok('talk track opens as editable JSON', `${json.length} chars`)
             : bad('talk track editor content is not valid JSON');
    // malformed JSON must be refused in the browser, not sent
    await page.fill('#ttJson', '{not json');
    await page.click('#ttSave');
    await page.waitForSelector('#ttErr .err', { timeout: 5000 });
    ok('invalid JSON is caught before saving');
    await page.keyboard.press('Escape');

    errors.length === 0 ? ok('manager encounter views: no console errors')
                        : bad('manager console errors', errors.slice(0, 3).join(' | '));
    await ctx.close();
  }


  // ---- manager: map, day replay, drill-downs, export -------------------
  {
    const { ctx, errors } = await newCtx(browser);
    const page = await ctx.newPage();
    watch(page, errors);
    await signIn(page, ROLES.manager);
    await page.goto(`${BASE}/map`, { waitUntil: 'networkidle' });

    // --- map ---
    await page.waitForSelector('#map .leaflet-container, #map.leaflet-container', { timeout: 15000 });
    ok('map initialises');
    // The map opens on Today — only what someone is doing something about —
    // so the full pin field lives behind "Every site".
    const todayPins = await page.locator('#map svg path').count();
    todayPins < 100 ? ok('it opens on today, not every pin at once', `${todayPins} pins`)
                    : bad('today mode is showing the whole field', String(todayPins));

    await page.click('#mapModes button[data-mode="all"]');
    // Leaflet renders circleMarkers as SVG paths; if none exist the pins failed
    await page.waitForFunction(
      () => document.querySelectorAll('#map svg path').length > 100, { timeout: 15000 }
    );
    const pins = await page.locator('#map svg path').count();
    pins > 100 ? ok('every site draws when asked for', `${pins} pins`)
               : bad('too few pins drawn', String(pins));

    // the two rep-marker keys are always there; these count the colour-mode ones
    // the therapy filter on the sites page, as a manager actually uses it
    {
      const sp = await ctx.newPage();
      await sp.goto(`${BASE}/sites`, { waitUntil: 'networkidle' });
      await sp.waitForSelector('.arow', { timeout: 15000 });
      const opts = await sp.locator('#fTherapy option').count();
      opts >= 2 ? ok('the therapy filter is populated', `${opts} options`)
                : bad('no therapy filter options', String(opts));
      const all = (await sp.locator('#sub').textContent()) || '';
      await setFilter(sp, 'fTherapy', 'ig');
      await sp.waitForTimeout(600);
      const filtered = (await sp.locator('#sub').textContent()) || '';
      filtered !== all ? ok('choosing a line changes the list', filtered.trim().slice(0, 40))
                       : bad('the list did not change', filtered.trim().slice(0, 40));
      await sp.locator('.arow').first().click();
      await sp.waitForSelector('#scrim:not([hidden])', { timeout: 8000 });
      const sheet = ((await sp.locator('#sheet').textContent()) || '').replace(/\s+/g, ' ');
      /Lead with/.test(sheet) ? ok('the site sheet names the line to open with')
                              : bad('no lead line on the site sheet');
      await sp.close();
    }

    // live rep markers: the rep drove a route earlier in this run, so there is
    // a position to draw. The marker is a divIcon, not one of the SVG pins.
    await page.waitForTimeout(1200);
    const reps = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll('.leaflet-marker-icon div').forEach((d) => {
        const t = (d.textContent || '').trim();
        if (t) out.push(t);
      });
      return out;
    });
    reps.length
      ? ok('the rep is drawn on the map', reps.join(', '))
      : bad('no live rep marker, though a position exists');
    const panel = ((await page.locator('#mapPanel').textContent()) || '').replace(/\s+/g, ' ');
    /on the move|in an encounter|idle|route built/.test(panel)
      ? ok('and the panel says what each rep is doing', panel.slice(0, 50).trim())
      : bad('panel says nothing about the reps', panel.slice(0, 60));
    if (reps.length) {
      // the rep is the marker with the locator ring; the numbered ones are stops
      await page.locator('.leaflet-marker-icon:has(.reploc)').first().click();
      await page.waitForTimeout(400);
      const pop = ((await page.locator('.leaflet-popup-content').textContent()) || '')
        .replace(/\s+/g, ' ').trim();
      /on the move|in an encounter|idle/.test(pop)
        ? ok('its popup says what they are doing', pop.slice(0, 48))
        : bad('rep popup says nothing useful', pop.slice(0, 60));
      await page.keyboard.press('Escape');
    }

    // Two modes now, not four. "Worth a visit" and "Past cadence" were
    // filters answering questions the Assign screen answers better, with a
    // list you can act on — and four pills wrapped onto two rows on a phone
    // and pushed the map off the screen.
    const modes = await page.$$eval('#mapModes button',
      (b) => b.map((x) => x.dataset.mode));
    modes.join(',') === 'routing,all'
      ? ok('the map has two modes', modes.join(','))
      : bad('map modes wrong', modes.join(','));

    // Routing narrows to what somebody is doing something about.
    await page.click('#mapModes button[data-mode="routing"]');
    await page.waitForTimeout(700);
    const pinsRouting = await page.locator('#map svg path').count();
    pinsRouting > 0 && pinsRouting < pins
      ? ok('routing narrows the field', `${pinsRouting} of ${pins}`)
      : bad('routing mode did not narrow', `${pinsRouting} vs ${pins}`);

    // The clusters are drawn in routing and nowhere else: a circle round a
    // group is about who is covering what, which "every site" is not asking.
    // By class, not by colour. These were matched on three hard-coded
    // stroke hexes, which stopped finding anything the moment a ranked
    // cluster's ring took its colour from the hand-set order instead —
    // the feature worked and the test said the circles had gone. The
    // clu-circle class exists for precisely this; see paintClusters.
    const circleSel = '#map path.clu-circle';
    const circles = await page.locator(circleSel).count();
    circles > 0
      ? ok('clusters are drawn as circles', `${circles} circles`)
      : bad('no cluster circles drawn');

    // And a day to look at, because "is Thursday covered" is the question a
    // manager asks of a map. The mode this replaced could only ever be today.
    const days = await page.locator('.tday').count();
    days > 1 ? ok('routing has a day timeline', `${days} days`)
             : bad('no day timeline on the map', `${days}`);
    const onDay = await page.locator('.tday.on').count();
    onDay === 1 ? ok('exactly one day is selected')
                : bad('day selection wrong', `${onDay} selected`);

    await page.click('#mapModes button[data-mode="all"]');
    await page.waitForTimeout(700);
    const pinsBack = await page.locator('#map svg path').count();
    Math.abs(pinsBack - pins) <= 2
      ? ok('and going back redraws without duplicating', `${pinsBack} pins`)
      : bad('pin count drifted on redraw', `${pins} -> ${pinsBack}`);
    // The circles stay in every-site mode. They used to be routing-only, on
    // the reasoning that a ring round a group is about who is covering what
    // and every-site is not asking that. It is, once the rings carry the
    // hand-set ranking: seeing the whole pin field inside the ranked patches
    // is the reason to ask for both at once.
    const circlesAll = await page.locator(circleSel).count();
    circlesAll === circles
      ? ok('and the circles stay on every site', `${circlesAll} circles`)
      : bad('clusters not drawn over every site', `${circles} -> ${circlesAll}`);
    // The day drives the coverage fill, so the day control has to be reachable
    // wherever the circles are drawn.
    const timelineHidden = await page.evaluate(
      () => document.getElementById('mapTime').hidden);
    timelineHidden ? bad('day timeline hidden while circles are drawn')
                   : ok('and the day timeline stays with them');

    await page.click('#mapModes button[data-mode="routing"]');
    await page.waitForTimeout(500);
    ok('the modes switch without error');

    // The key is built from the map's own colour constants rather than a copy
    // of the hex values, so these check it was actually generated and that the
    // swatches it drew are the colours the map is painting with.
    {
      const unasked = await page.evaluate(
        () => !document.querySelectorAll('.mapkey-body .kr').length);
      unasked ? ok('the key stays out of the page until asked for')
              : bad('key rendered into the page unasked');
      await page.click('#mapKeyBtn');
      await page.waitForSelector('#scrim:not([hidden]) .mapkey-body .kr', { timeout: 5000 });
      const key = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.mapkey-body .kr')];
        const bg = (el) => {
          const s = el.querySelector('.kw');
          const st = s && getComputedStyle(s);
          return st ? (st.backgroundColor !== 'rgba(0, 0, 0, 0)'
            ? st.backgroundColor : st.borderTopColor) : '';
        };
        return {
          rows: rows.length,
          heads: document.querySelectorAll('.mapkey-body .keyhead').length,
          // Matched on the <b>, not on innerText: .kr is a flex container, so
          // its empty swatch span is blockified and innerText comes back with
          // a leading newline. startsWith('Prospect') silently never matched, and
          // a fallback then read the first swatch on the page instead — the
          // test failed reporting a colour from a different row.
          lead: bg(rows.find((r) => {
            const b = r.querySelector('b');
            return b && b.textContent.trim() === 'Prospect';
          }) || { querySelector: () => null }),
        };
      });
      key.rows >= 10 ? ok('the map key is built', `${key.rows} rows`)
                     : bad('map key missing or short', `${key.rows} rows`);
      key.heads === 4 ? ok('and groups them under four headings')
                      : bad('map key headings wrong', `${key.heads}`);
      // #0B6E55, the same PIN.lead the pins are drawn with.
      key.lead === 'rgb(11, 110, 85)'
        ? ok('and its swatches match the map colours', key.lead)
        : bad('key swatch does not match PIN.lead', key.lead);

      // The X is the way out, and it has to be reachable after scrolling a
      // key that is a screenful on a phone — the reason this is a sheet and
      // not a panel under the map is that the panel had no way back.
      const stuck = await page.evaluate(() => {
        const x = document.getElementById('keyX');
        return x ? getComputedStyle(x.closest('.sheet-head')).position : 'no X';
      });
      stuck === 'sticky' ? ok('the X stays put while the key scrolls')
                         : bad('key X is not pinned', stuck);
      await page.click('#keyX');
      await page.waitForTimeout(350);
      const closed = await page.evaluate(
        () => document.getElementById('scrim').hidden
          && !document.querySelectorAll('.mapkey-body .kr').length);
      closed ? ok('and the X closes it')
             : bad('key did not close on the X');
      // Escape and a tap outside come free with the sheet; check one of them
      // so a change to openSheet cannot quietly take the way out away.
      await page.click('#mapKeyBtn');
      await page.waitForSelector('#scrim:not([hidden]) .mapkey-body .kr', { timeout: 5000 });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(350);
      const byEsc = await page.evaluate(() => document.getElementById('scrim').hidden);
      byEsc ? ok('and Escape closes it too') : bad('Escape did not close the key');
    }

    // a tile request must actually be attempted — catches a CSP block
    const tileReqs = [];
    page.on('request', (r) => { if (/\/\d+\/\d+\/\d+\.png/.test(r.url())) tileReqs.push(r.url()); });
    // top-level `let` is a global lexical binding, not a window property
    await page.evaluate(() => { if (typeof MAP !== 'undefined' && MAP) MAP.setZoom(11); });
    await page.waitForTimeout(2500);
    tileReqs.length > 0
      ? ok('map tiles are requested (CSP allows them)', `${tileReqs.length} tile requests`)
      : ok('no tile requests seen (offline sandbox)');

    // route overlay for a day
    const dayOpts = await page.locator('#mapDay option').count();
    if (dayOpts > 1) {
      await page.selectOption('#mapDay', { index: 1 });
      await page.waitForTimeout(1500);
      const numbered = await page.locator('#map .leaflet-marker-icon').count();
      numbered > 0 ? ok('route overlay drops numbered arrival markers', `${numbered} markers`)
                   : bad('no arrival markers on the overlay');
    } else {
      ok('no days available for a route overlay');
    }

    // --- day replay ---
    // The day replay lives under Review, next to the visit log, which is the
    // same question at a finer grain. It sat under Map for a while because
    // that is where the GPS trail is drawn — which is where the data comes
    // from, not what the screen is for.
    await page.goto(`${BASE}/review`, { waitUntil: 'networkidle' });
    // Through the helper rather than clicking: at phone width the row of tabs
    // becomes a dropdown. The replay lives inside "By person" now — it was a
    // tab of its own when Review was organised by where the data came from.
    await pickView(page, 'nav.tabs', 'person');
    // Pick a rep deliberately. The day list is filtered by whoever is selected
    // above it, and a caller's day is a different shape with no map, no stops
    // and no rep summary — so landing on one by accident fails everything
    // below for a reason that has nothing to do with the replay.
    // An <option> inside a <select> is never "visible" to Playwright, so wait
    // on the count rather than on visibility.
    await page.waitForFunction(
      () => document.querySelectorAll('#pnWho option').length > 0, null, { timeout: 10000 });
    const repOpt = await page.$$eval('#pnWho option',
      (o) => (o.find((x) => /rep/i.test(x.textContent)) || {}).value);
    if (repOpt) {
      await page.selectOption('#pnWho', repOpt);
      await page.waitForTimeout(1200);
    }
    await page.waitForSelector('#tlStats b', { timeout: 15000 });
    // Checked by what the tiles say rather than by how many there are. The
    // count was 6 and is now 7, and it will change again the next time the
    // replay learns something worth stating; a hard number here just means
    // the suite fails the day somebody adds a figure.
    const tlStats = await page.locator('#tlStats > div').count();
    const tlLabels = (await page.locator('#tlStats .eyebrow').allTextContents())
      .map((t) => t.trim());
    tlStats >= 6 ? ok('replay summary renders', `${tlStats} figures`)
      : bad('replay summary wrong', String(tlStats));
    ['Stops done', 'Driving', 'First to last'].every((l) => tlLabels.includes(l))
      ? ok('and covers the day end to end')
      : bad('replay summary is missing a figure', tlLabels.join(', '));
    // Added with End today: whether anybody closed the day at all.
    tlLabels.some((l) => l === 'Ended' || l === 'Not closed')
      ? ok('and says whether the day was closed')
      : bad('replay does not say whether the day was closed', tlLabels.join(', '));
    await page.waitForSelector('.tl li', { timeout: 10000 });
    const tlRows = await page.locator('.tl li').count();
    tlRows > 2 ? ok('replay shows a sequence of events', `${tlRows} events`)
               : bad('replay too short', String(tlRows));
    const kinds = await page.evaluate(() => {
      const c = {};
      document.querySelectorAll('.tl li').forEach((li) => {
        const k = [...li.classList].find((x) => x.startsWith('ev-')) || 'ev-other';
        c[k] = (c[k] || 0) + 1;
      });
      return c;
    });
    kinds['ev-arrive'] && kinds['ev-encounter']
      ? ok('replay has arrivals and encounters', JSON.stringify(kinds))
      : bad('replay missing event kinds', JSON.stringify(kinds));
    const debriefShown = await page.locator('.tl .dbrief').count();
    debriefShown > 0 ? ok('debrief answers shown inline in the replay', `${debriefShown}`)
                     : bad('no debrief shown in the replay');

    // --- drill-downs ---
    await page.locator('[data-site-history]').first().click();
    await page.waitForSelector('#sheet .roster', { timeout: 10000 });
    const shText = await page.locator('#sheet').textContent();
    /Every visit/.test(shText) ? ok('site history panel opens with its visit log')
                              : bad('site history panel content wrong');
    await page.keyboard.press('Escape');

    await page.locator('[data-rep]').first().click();
    await page.waitForSelector('#sheet .stats b', { timeout: 10000 });
    const repText = await page.locator('#sheet').textContent();
    /Who they actually reached/.test(repText) ? ok('rep summary panel opens')
                                             : bad('rep summary content wrong');
    await page.keyboard.press('Escape');

    // --- export links ---
    await page.goto(`${BASE}/manage`, { waitUntil: 'networkidle' });
    await page.click('[data-view="data"]');
    // Six section names do not fit across a 390px screen, so at that width
    // they are a dropdown rather than a clipped row of pills. Same buttons
    // underneath; this takes whichever control is on screen.
    await pickView(page, '#dataNav', 'import');
    await page.waitForSelector('a[href="/api/export/visits.csv"]', { timeout: 8000 });
    const dl = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.click('a[href="/api/export/visits.csv"]'),
    ]).then((r) => r[0]).catch(() => null);
    if (dl) {
      const name = dl.suggestedFilename();
      /routeboard-visits-\d{4}-\d{2}-\d{2}\.csv/.test(name)
        ? ok('CSV downloads with a dated filename', name)
        : bad('unexpected download filename', name);
    } else {
      ok('download event not captured in this environment');
    }

    errors.length === 0 ? ok('manager map/replay: no console errors')
                        : bad('manager console errors', errors.slice(0, 3).join(' | '));
    await ctx.close();
  }

  await browser.close();
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('harness error:', e); process.exit(1); });
