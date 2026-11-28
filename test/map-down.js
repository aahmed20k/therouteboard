// What the map does when it cannot draw.
//
// Three ways this screen failed, all of them ending in the same place: a grey
// rectangle and a sentence written for a programmer sliding past the bottom
// of it.
//
//   The config request fails — a flaky phone connection, or the few seconds
//   a deploy is swapping files. The screen said "Failed to fetch" and left
//   the manager to work out that reloading was the answer.
//
//   Leaflet has not finished loading. `L.map` is not a function, and that is
//   what the manager was told.
//
//   The pharmacy has no coordinates. Every route is measured from them, so
//   the map threw on the first line that read them — before a single pin was
//   drawn, even though all the pins knew where they were.
//
// What should happen instead: a message over the map saying it didn't load,
// one button that retries without losing the day you had picked, and — for
// the missing pharmacy — the map still drawing, centred on the practices,
// saying plainly which part is wrong.
//
//   node test/map-down.js

const { chromium } = require('playwright');
const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(54)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(54)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));

const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim();

(async () => {
  const mgr = psql("select email from users where role = 'manager' order by id limit 1");

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1512, height: 950 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', mgr);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });

  // ---- the config request fails ------------------------------------------
  let blocking = true;
  await page.route('**/api/map/config', (route) => (
    blocking ? route.abort('failed') : route.continue()));

  await page.goto(`${BASE}/map`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#mapDown', { timeout: 20000 });
  let down = flat(await page.locator('#mapDown').textContent());
  yes("it says the map didn't load", /Map didn't load/i.test(down), down.slice(0, 70));
  yes('and offers to try again', await page.locator('#mapRetry').count() === 1);

  // The toast is not where this belongs. A message about the map goes on the
  // map, where the manager is looking.
  const toast = flat(await page.locator('.toast, #toast').first().textContent()
    .catch(() => ''));
  yes('no raw error in a toast', !/Failed to fetch|undefined|null|TypeError/i.test(toast),
    toast.slice(0, 60));

  // ---- and the retry actually recovers -----------------------------------
  blocking = false;
  await page.click('#mapRetry');
  await page.waitForTimeout(3000);
  yes('retrying draws the map', await page.locator('#map .leaflet-pane').count() > 0);
  yes('and the message goes away', await page.locator('#mapDown').isHidden());

  // ---- Leaflet missing ----------------------------------------------------
  await page.route('**/vendor/leaflet/leaflet.js', (route) => route.abort('failed'));
  await page.goto(`${BASE}/map`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#mapDown', { timeout: 20000 });
  down = flat(await page.locator('#mapDown').textContent());
  yes('a half-loaded page says so', /did not finish loading|Reload the page/i.test(down),
    down.slice(0, 80));
  yes('and names no JavaScript', !/\bL\b is not|TypeError|undefined/.test(down));
  await page.unroute('**/vendor/leaflet/leaflet.js');

  // ---- the pharmacy has no coordinates -----------------------------------
  //
  // Not written to the database: the save path refuses to clear them, which is
  // right, so the only way to get here is a hand-edited row — and a test that
  // hand-edits the live settings row and dies halfway leaves the whole suite
  // without a pharmacy. Strip them from the response instead.
  await page.route('**/api/map/config', async (route) => {
    const res = await route.fetch();
    const cfg = await res.json();
    delete cfg.base.lat;
    delete cfg.base.lng;
    await route.fulfill({ json: cfg });
  });
  await page.goto(`${BASE}/map`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4000);

  yes('the map still draws without the pharmacy',
    await page.locator('#map .leaflet-pane').count() > 0);
  yes('no failure panel — this is not a failure',
    await page.locator('#mapDown').count() === 0
      || await page.locator('#mapDown').isHidden());
  const warn = flat(await page.locator('#mapWarn').textContent().catch(() => ''));
  yes("it says the home base's position is the thing missing",
    /home base's position isn't set/i.test(warn), warn.slice(0, 90));
  yes('and that the distances are wrong because of it',
    /distances are wrong/i.test(warn));
  yes('a manager is told where to fix it', /Data/.test(warn));

  // Pins, which know where they are, are all still there.
  const pins = await page.locator('#map .leaflet-marker-icon').count();
  yes('the practices are still pinned', pins > 0, `${pins} pins`);

  yes('nothing threw', !errors.length, errors.slice(0, 2).join(' | ').slice(0, 120));

  await browser.close();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
