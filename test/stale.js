// A page older than the server it is talking to.
//
// This is the failure the manager hit: Safari kept an old calls.html whose
// script tag read /static/js/calls.js with no version on it, asked for exactly
// that, and the server handed back the new file. New code, old markup, and the
// page died on $('progress') — an element that did not exist when that HTML
// was written. What the user saw was a stack trace where the screen should be.
//
// Fingerprinting the assets cannot fix this, because the HTML is what names
// them. Three things do, and this suite drives all three in a real browser:
//
//   1. a page may not be stored at all, so the window is as small as possible
//   2. every response says which build it came from, so an open page can tell
//      it has fallen behind and reload itself — once, never in a loop
//   3. and if it is still stale after that, it says so in words
//
//   node test/stale.js

const { chromium } = require('playwright');
const { assignToCaller } = require('./assign-caller');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(54)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(54)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

// calls.html as it stood before the manager's progress view existed, pointing
// at the scripts the way an un-fingerprinted page does.
const OLD_CALLS_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Calls</title><link rel="stylesheet" href="/static/css/app.css"></head><body>
<header class="top"><div class="wrap wrap-wide"></div></header>
<main class="wrap wrap-wide">
 <div class="shift" id="shift" hidden><div class="shift-nums">
   <span><b id="sDone">0</b> called</span><span><b id="sReached">0</b> reached</span></div></div>
 <section id="dialer" hidden></section>
 <nav class="subnav" id="subnav" hidden>
  <button class="link" data-view="queue">The queue</button>
  <button class="link" data-view="mine">My calls</button>
  <span class="subnav-right"><select id="fZone"></select><select id="fNeed"></select></span></nav>
 <h2 class="sec" id="listHead">Call list</h2><p class="sub" id="sub">Loading…</p>
 <div class="alist" id="list"></div><p class="footnote" id="foot"></p>
</main>
<script src="/static/js/common.js"></script><script src="/static/js/calls.js"></script>
</body></html>`;

async function signIn(browser, email) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 900 } });
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(e.message));
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  return { ctx, page };
}

(async () => {
  const browser = await chromium.launch();

  // --- the headers that keep the window small ------------------------------
  {
    const res = await fetch(`${BASE}/login`);
    const cc = res.headers.get('cache-control') || '';
    yes('a page may not be stored, only fetched', /no-store/.test(cc), cc);
    yes('and it carries the build it was served from',
      /^[a-f0-9]{10}$/.test(res.headers.get('x-build') || ''), res.headers.get('x-build'));
    const html = await res.text();
    yes('which is in the markup too, for the page to compare against',
      html.includes(`<meta name="build" content="${res.headers.get('x-build')}">`));
    yes('and the scripts are asked for by version',
      /src="\/static\/js\/[^"]+\?v=[a-f0-9]{10}"/.test(html));
  }

  // --- a page from an older deploy reloads itself, once --------------------
  {
    // "comes back working" below means the dialer is on the screen, and the
    // dialer only draws when the caller has practices on their list.
    assignToCaller();
    const { ctx, page } = await signIn(browser, 'caller@example.test');
    const asked = [];
    // Matched on the path, not a glob, because the reload deliberately adds a
    // query string and a glob that misses it would make this test pass by
    // never seeing the second request.
    await page.route((u) => new URL(u).pathname === '/calls', async (route, req) => {
      asked.push(req.url());
      const real = await route.fetch();
      let html = await real.text();
      if (asked.length === 1) html = html.replace(/content="[a-f0-9]{10}"/, 'content="0000000000"');
      route.fulfill({ contentType: 'text/html', body: html });
    });

    await page.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(2500);
    eqq('a page from an older build reloads itself', asked.length, 2);
    // The reload has to go to a URL the browser has never seen. Safari will
    // answer a plain reload out of its own cache even though the page was
    // sent no-store, and then the page comes back exactly as stale as it
    // was — with the one-shot guard already spent, so it never tries again.
    yes('and asks for it in a way no cache can answer',
      /[?&]_b=[a-f0-9]{10}/.test(asked[1] || ''), asked[1]);
    yes('and comes back working', await page.locator('.dial').count() > 0);
    yes('with the cache-buster taken straight back out of the address bar',
      !/_b=/.test(page.url()), page.url());

    // the guard is per-build, so a real bug can never become a reload loop
    await page.waitForTimeout(2000);
    eqq('it does not loop', asked.length, 2);
    await ctx.close();
  }

  // --- reloading must not lose where the person was ------------------------
  {
    // The caller's confirming list is reached by a query string. A reload that
    // dropped it would land them back on the queue, which is a different
    // screen and a worse bug than the staleness it was fixing.
    const { ctx, page } = await signIn(browser, 'caller@example.test');
    const asked = [];
    await page.route((u) => new URL(u).pathname === '/calls', async (route, req) => {
      asked.push(req.url());
      const real = await route.fetch();
      let html = await real.text();
      if (asked.length === 1) html = html.replace(/content="[a-f0-9]{10}"/, 'content="0000000000"');
      route.fulfill({ contentType: 'text/html', body: html });
    });
    await page.goto(`${BASE}/calls?view=confirm`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(2500);
    eqq('a page opened on a particular view still reloads', asked.length, 2);
    yes('  and the reload keeps the view it was on',
      /view=confirm/.test(asked[1] || ''), asked[1]);
    yes('  and ends up back on that view, with a clean address',
      /view=confirm/.test(page.url()) && !/_b=/.test(page.url()), page.url());
    await ctx.close();
  }

  // --- and if it is still stale, it says so --------------------------------
  {
    const { ctx, page } = await signIn(browser, 'manager@example.test');
    await page.route('**/calls', (r) => r.fulfill({ contentType: 'text/html', body: OLD_CALLS_HTML }));
    await page.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1500);

    const body = (await page.locator('main').innerText()).trim();
    yes('old markup does not take the page down with it',
      /out of date/i.test(body), body.slice(0, 60));
    yes('it offers a way out', await page.locator('#rbHard').count() === 1);
    eqq('and nothing was thrown at the user', page.__errors.length, 0);
    await ctx.close();
  }

  console.log(`\n────────────────────────────────\npassed ${pass}   failed ${fail}`);
  await browser.close();
  process.exit(fail ? 1 : 0);
})();
