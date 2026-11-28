// Changing a route, in a real browser, at the size it will be used.
//
// The endpoint tests in route-editing.sh prove the rules hold. This proves a
// manager can actually reach them: that the route opens from the list, that
// the arrows and the cross do what they say, that adding a practice works,
// and that none of it falls apart at 390px — which is where a manager will be
// standing when a practice rings to say they are shut.

const { chromium } = require('playwright');
const { Client } = require('pg');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const PHONE = { width: 390, height: 844 };

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(54)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(54)} ${extra}`));
const yes = (l, cond, extra = '') => (cond ? ok(l, extra) : bad(l, extra));
const eq = (l, got, want) =>
  (String(got) === String(want) ? ok(l, got) : bad(l, `got ${got} want ${want}`));

(async () => {
  const db = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', database: 'routeboard' });
  await db.connect();
  const rep = (await db.query("SELECT id FROM users WHERE email='rep@example.test'")).rows[0].id;
  const biz = (await db.query(
    "SELECT to_char(now() AT TIME ZONE 'America/New_York','YYYY-MM-DD') d")).rows[0].d;
  const day = new Date(Date.parse(`${biz}T12:00:00Z`) + 13 * 86400000).toISOString().slice(0, 10);
  // The most spread-out zone, so re-ordering has something to recover.
  const zone = (await db.query(
    `SELECT z.name FROM zones z JOIN sites s ON s.zone_id = z.id
     WHERE s.active AND s.lat IS NOT NULL GROUP BY z.name HAVING count(*) >= 10
     ORDER BY (max(s.lat)-min(s.lat)) + (max(s.lng)-min(s.lng)) DESC LIMIT 1`)).rows[0].name;
  await db.query('DELETE FROM day_plans WHERE user_id = $1 AND plan_date = $2', [rep, day]);

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: PHONE, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  await page.goto(`${BASE}/login`);
  await page.fill('#email', 'manager@example.test');
  await page.fill('#pw', PW);
  await Promise.all([page.waitForURL(/\/(dashboard|sites)/), page.click('#go')]);

  // Build the route through the screen a manager actually uses.
  //
  // Wait for the route list to have drawn before touching anything. The
  // button exists in the markup from the first byte, but nothing is wired to
  // it until the page has booted, so clicking early does nothing at all and
  // the failure arrives later as a timeout on the sheet that never opened.
  // On an idle machine the boot wins the race; under a full test run it does
  // not.
  await page.goto(`${BASE}/assign`);
  await page.waitForSelector('#routeList table, #routeList .empty', { timeout: 30000 });
  await page.click('#btnAssign');
  await page.waitForSelector('#aUser', { timeout: 15000 });
  await page.selectOption('#aUser', String(rep));
  await page.fill('#aDate', day);
  await page.selectOption('#aZone', { label: new RegExp(`^${zone} —`) }).catch(async () => {
    // the option carries a count after the name, so fall back to a value match
    await page.selectOption('#aZone', zone);
  });
  // Stops is a number you type now, not a dropdown with four choices in it.
  await page.fill('#aN', '8');
  await page.click('#aGo');

  // --- open it ---------------------------------------------------------------
  // Waiting for the row itself rather than for a fixed number of seconds:
  // building a route is a real piece of work and takes as long as it takes.
  const row = page.locator(`[data-routeopen="${day}"][data-routerep="${rep}"]`);
  await row.first().waitFor({ timeout: 30000 });
  ok('a route is built from the Assign screen');
  yes('and it is in the list of routes', await row.count() > 0);
  await row.first().click();
  await page.waitForSelector('.erow', { timeout: 15000 });
  await page.waitForTimeout(500);

  const stops = () => page.locator('.erow').count();
  const names = () => page.$$eval('.erow .nm strong', (e) => e.map((x) => x.textContent.trim()));
  const seqs = () => page.$$eval('.eseq', (e) => e.map((x) => x.textContent.trim()));
  const miles = async () => Number(
    /(\d+) mi/.exec(await page.textContent('.routehead .eyebrow'))[1]);

  const n0 = await stops();
  yes('it opens on the whole route', n0 >= 4, `${n0} stops`);
  eq('numbered from one, in order', (await seqs()).join(','),
    Array.from({ length: n0 }, (_, i) => i + 1).join(','));
  const built = await miles();
  yes('and it says what the day costs in miles', built > 0, `${built} mi`);

  // --- the header does not get cut off --------------------------------------
  const head = await page.evaluate(() => {
    const e = document.querySelector('.routehead .eyebrow');
    return { clipped: e.scrollWidth > e.clientWidth + 1, text: e.textContent.trim() };
  });
  yes('the summary is readable rather than truncated', !head.clipped, head.text);

  // --- moving a stop ---------------------------------------------------------
  const before = await names();
  await page.locator('.erow:not(.settled) [data-rmove][data-dir="-1"]:not([disabled])')
    .first().click();
  await page.waitForTimeout(1200);
  const after = await names();
  yes('the up arrow moves a stop earlier',
    before[0] !== after[0] || before[1] !== after[1],
    `${before[1]} moved above ${before[0]}`);
  eq('and the numbering stays whole', (await seqs()).join(','),
    Array.from({ length: n0 }, (_, i) => i + 1).join(','));
  yes('the first stop cannot be moved up',
    await page.locator('.erow .eact [data-rmove][data-dir="-1"]').first().isDisabled());
  yes('and the last cannot be moved down',
    await page.locator('.erow .eact [data-rmove][data-dir="1"]').last().isDisabled());

  // --- putting it back the shortest way --------------------------------------
  const scrambled = await miles();
  await page.click('#btnRouteOpt');
  await page.waitForTimeout(1800);
  const fixed = await miles();
  yes('"shortest order" puts the day back to its shortest',
    fixed <= scrambled, `${scrambled} mi -> ${fixed} mi`);
  eq('  and it is the length the route was built at', fixed, built);

  // --- taking one off --------------------------------------------------------
  // By stop id, not by name: two practices in this list can share a name at
  // different addresses, and a name check would pass or fail on which one.
  const goner = (await names())[2];
  const gonerId = await page.locator('[data-rdrop]').nth(2).getAttribute('data-rdrop');
  await page.locator('[data-rdrop]').nth(2).click();
  await page.waitForTimeout(1200);
  eq('the cross takes a stop off', await stops(), n0 - 1);
  yes('  and that stop is gone from the list',
    (await page.locator(`[data-rdrop="${gonerId}"]`).count()) === 0, goner);
  eq('  with the numbering closed up', (await seqs()).join(','),
    Array.from({ length: n0 - 1 }, (_, i) => i + 1).join(','));

  // --- putting one on -------------------------------------------------------
  await page.click('#btnRouteAdd');
  await page.waitForSelector('#addQ', { timeout: 10000 });
  yes('the search starts empty rather than listing everything',
    (await page.locator('[data-addstop]').count()) === 0);
  await page.fill('#addQ', goner.slice(0, 8));
  await page.waitForTimeout(1200);
  const hits = await page.locator('[data-addstop]').count();
  yes('searching finds practices', hits > 0, `${hits} matches`);
  // Whichever practice the first hit actually is — the search matches on a
  // name fragment and several practices round here share one, so comparing
  // against the one that was removed asserts something that is only sometimes
  // true.
  const added = (await page.locator('[data-addstop] .nm strong').first().textContent()).trim();
  await page.locator('[data-addstop]').first().click();
  await page.waitForTimeout(1500);
  eq('and one can be added back', await stops(), n0);
  const lastRow = (await page.locator('.erow .nm strong').last().textContent()).trim();
  yes('  it goes on the end, where it can be seen', lastRow === added, `${added}`);

  // --- it still fits on a phone ---------------------------------------------
  eq('nothing runs off the side of the screen', await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth) <= 1, 'true');
  const small = await page.evaluate(() => {
    const out = [];
    for (const b of document.querySelectorAll('.erow button, .routebar .btn')) {
      const r = b.getBoundingClientRect();
      if (r.height > 0 && r.height < 34) out.push(`${b.textContent.trim().slice(0, 8)} ${Math.round(r.height)}px`);
    }
    return [...new Set(out)].slice(0, 3);
  });
  yes('every control is big enough for a thumb', small.length === 0, small.join(', '));
  const squeezed = await page.evaluate(() => {
    const out = [];
    for (const row of document.querySelectorAll('.erow')) {
      const nm = row.querySelector(':scope > .nm');
      if (!nm) continue;
      const w = nm.getBoundingClientRect().width;
      const rw = row.getBoundingClientRect().width;
      if (w < rw * 0.45) out.push(`${Math.round(w)} of ${Math.round(rw)}px`);
    }
    return out.slice(0, 2);
  });
  yes('and the practice name gets most of the row', squeezed.length === 0, squeezed.join(', '));

  // --- back out --------------------------------------------------------------
  await page.click('#btnRouteBack');
  await page.waitForTimeout(900);
  // One table for today onwards, and a second behind "Earlier" when there are
  // past days — a route list is a diary and a diary reads forwards.
  yes('the back arrow returns to the list of routes',
    await page.locator('#routeList table').count() >= 1);
  yes('  and the Routes tab is still the one lit up',
    await page.locator('nav.tabs button[data-view="routes"][aria-current="true"]').count() === 1);

  // --- a rep sees the same route, with no handles on it ----------------------
  const repCtx = await browser.newContext({ viewport: PHONE, deviceScaleFactor: 1 });
  const repPage = await repCtx.newPage();
  await repPage.goto(`${BASE}/login`);
  await repPage.fill('#email', 'rep@example.test');
  await repPage.fill('#pw', PW);
  await Promise.all([repPage.waitForURL(/\/(route|sites)/), repPage.click('#go')]);
  await repPage.goto(`${BASE}/assign`);
  await repPage.waitForTimeout(1200);
  yes('a rep cannot open the Assign screen at all',
    !/\/assign/.test(new URL(repPage.url()).pathname)
    || (await repPage.locator('[data-routeopen]').count()) === 0,
    new URL(repPage.url()).pathname);
  await repCtx.close();

  yes('no console errors anywhere in that', errors.length === 0, errors.slice(0, 2).join(' | '));

  await browser.close();
  await db.query('DELETE FROM day_plans WHERE user_id = $1 AND plan_date = $2', [rep, day]);
  await db.end();

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})();
