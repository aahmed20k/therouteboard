// Every page, as every role, with the console listened to.
//
// Written after a ReferenceError sat on the manager's map for two days.
// paintFocusRoute read a const that had gone out of scope, threw every time
// it ran, and loadMap turned that into the "Map didn't load" sheet — which
// covered the screen and swallowed every click underneath it. Opening a rep's
// route took the whole map down.
//
// The browser suite was failing on it the whole time. It reported DID NOT
// REPORT, because the sheet ate the click it was waiting on and it timed out
// instead of failing on a named assertion, and a suite that cannot say what
// broke is easy to read past. It was read past.
//
// So this does the dumbest possible thing on purpose: open each page as each
// role, wait for it to settle, and fail on anything the console calls an
// error. No clicking, no assertions about content — the other suites do that.
// This one only asks whether the page is throwing, which is the question
// nobody thinks to ask until something like the above has already shipped.
//
// What it does NOT cover, stated plainly because it was checked: it would not
// have caught the bug described above. paintFocusRoute only runs when a
// manager clicks a rep to focus their route, and nothing here clicks
// anything. Putting the bug back and running this produced 39 passed, 0
// failed. test/browser.js is what exercises that path, and it did detect it —
// the failure was that it timed out on a swallowed click instead of naming an
// assertion, so it read as DID NOT REPORT rather than as a bug.
//
// This covers the other half: an error thrown on load, on any page, for any
// role, which nothing else looks at across the whole matrix.
//
//   node test/console-sweep.js
//
// Needs the server on :3000 and the five test accounts.

const { chromium } = require('playwright');

const BASE = process.env.RB_BASE || 'http://localhost:3000';
const PW = process.env.RB_PASSWORD || 'localtestpassword1';

const ROLES = {
  manager: 'manager@example.test',
  rep: 'rep@example.test',
  owner: 'owner@example.test',
  intake: 'intake@example.test',
  caller: 'caller@example.test',
};

const PAGES = ['dashboard', 'route', 'sites', 'map', 'assign', 'calendar',
  'review', 'manage', 'calls', 'intake', 'chat', 'email', 'help'];

// Noise that is the sandbox rather than the app. Map tiles and the push
// endpoint reach hosts a test box has no route to; a 403 on a page this role
// is not allowed is the permission system working, not a fault.
const IGNORE = [
  /ERR_TUNNEL_CONNECTION_FAILED/, /ERR_NAME_NOT_RESOLVED/, /ERR_INTERNET_DISCONNECTED/,
  /net::ERR_FAILED/, /Failed to load resource.*\b(401|403|404)\b/,
  /favicon/, /\bgeoapify\b/i, /tile/i,
];
const noise = (t) => IGNORE.some((re) => re.test(t));

let pass = 0; let fail = 0;
const ok = (m, x = '') => { console.log(`ok    ${m.padEnd(46)} ${x}`); pass += 1; };
const bad = (m, x = '') => { console.log(`FAIL  ${m.padEnd(46)} ${x}`); fail += 1; };

async function signIn(browser, email) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 25000 });
  return { ctx, page };
}

async function run() {
  const browser = await chromium.launch();
  try {
    for (const [role, email] of Object.entries(ROLES)) {
      const { ctx, page } = await signIn(browser, email);
      for (const name of PAGES) {
        const seen = [];
        const onConsole = (m) => {
          if (m.type() === 'error' && !noise(m.text())) seen.push(m.text());
        };
        // A thrown error never reaches console.error if something catches it,
        // which is exactly what hid the map bug. Listen for both.
        const onError = (e) => {
          const s = e.stack || e.message || String(e);
          if (!noise(s)) seen.push(`threw: ${s.split('\n').slice(0, 2).join(' | ')}`);
        };
        page.on('console', onConsole);
        page.on('pageerror', onError);
        try {
          const res = await page.goto(`${BASE}/${name}`, { waitUntil: 'domcontentloaded' });
          // A page this role may not open is a redirect or a 403, and that is
          // the permission system doing its job. Skip it rather than call it
          // a pass, so the count says what was actually looked at.
          const status = res ? res.status() : 0;
          const landed = new URL(page.url()).pathname.replace('/', '');
          if (status === 403 || (landed !== name && landed !== '')) {
            page.off('console', onConsole); page.off('pageerror', onError);
            continue;
          }
          await page.waitForTimeout(3500);
        } catch (e) {
          seen.push(`navigation failed: ${e.message.split('\n')[0]}`);
        }
        page.off('console', onConsole);
        page.off('pageerror', onError);
        if (seen.length) bad(`${role} /${name}`, seen.slice(0, 2).join(' ;; ').slice(0, 150));
        else ok(`${role} /${name}`);
      }
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exitCode = fail ? 1 : 0;
}

run().catch((e) => {
  console.log(`FAIL  harness: ${e.message.split('\n')[0]}`);
  console.log('\npassed 0   failed 1');
  process.exitCode = 1;
});
