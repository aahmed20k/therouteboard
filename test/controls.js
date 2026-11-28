// Dead-control audit.
//
// The failure that keeps recurring here is a button that renders perfectly and
// does nothing, because its handler was written as an inline onclick that the
// Content-Security-Policy blocks. You cannot see it in the markup and curl will
// never catch it.
//
// So: before any page script runs, wrap addEventListener and remember every
// element that gets one. Then walk the app as each role, open the sheets, and
// list any visible button that has no listener of its own, is not covered by
// the delegated handlers, and is not a form submit. Clicking "Close" on a
// dialog is also checked for real — it has to actually close.
//
//   node test/controls.js

const { chromium } = require('playwright');
const { assignToCaller } = require('./assign-caller');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
let PASS = 0, FAIL = 0;

const ok = (label, extra = '') =>
  (PASS++, console.log(`ok    ${label.padEnd(54)} ${extra}`));
const bad = (label, extra = '') =>
  (FAIL++, console.log(`FAIL  ${label.padEnd(54)} ${extra}`));

// Which attributes are handled by a document-level listener? Rather than keep a
// hand-written list that silently rots, read it out of the shipped JavaScript:
// every delegated handler in this app is written as closest('[data-...]').
async function delegatedSelectors(page) {
  const sources = ['common.js', 'manage.js', 'route.js', 'sites.js', 'intake.js',
                   'dashboard.js', 'calls.js'];
  const found = new Set();
  for (const f of sources) {
    const res = await page.request.get(`${BASE}/static/js/${f}`);
    if (!res.ok()) continue;
    const text = await res.text();
    for (const m of text.matchAll(/closest\(\s*'([^']+)'\s*\)/g)) {
      // a handler may list several: '[data-reinvite],[data-toggle]'
      m[1].split(',').forEach((s) => s.trim() && found.add(s.trim()));
    }
  }
  return [...found];
}

const RECORDER = () => {
  window.__withListener = new WeakSet();
  const orig = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, fn, opts) {
    if (type === 'click' || type === 'submit' || type === 'change') {
      try { window.__withListener.add(this); } catch (e) { /* not an element */ }
    }
    return orig.call(this, type, fn, opts);
  };
  // el.onclick = fn is read directly at audit time instead of being patched
  // here: overriding that property descriptor breaks the very assignment we
  // are trying to observe.
};

async function deadControls(page, delegated) {
  return page.evaluate((sels) => {
    const out = [];
    for (const el of document.querySelectorAll('button, [role="button"]')) {
      if (el.offsetParent === null && el.getClientRects().length === 0) continue; // not visible
      // Leaflet gives its markers and controls role="button" and runs its own
      // event plumbing; the map's behaviour is covered by the browser suite
      if (el.closest('.leaflet-container')) continue;
      if (window.__withListener && window.__withListener.has(el)) continue;
      if (typeof el.onclick === 'function') continue;
      if (sels.some((s) => { try { return el.matches(s) || el.closest(s); } catch (e) { return false; } })) continue;
      // a submit button works if its form has a submit handler
      const form = el.closest('form');
      if (form && (el.type === 'submit' || !el.type) &&
          window.__withListener && window.__withListener.has(form)) continue;
      if (el.hasAttribute('onclick')) { out.push({ label: (el.textContent || '').trim().slice(0, 30), why: 'inline onclick (CSP blocks it)' }); continue; }
      out.push({ label: (el.textContent || '').trim().slice(0, 30) || el.id || '(no label)', why: 'no handler' });
    }
    return out;
  }, delegated);
}

// A hidden element is never "visible", so waitForSelector('#scrim[hidden]')
// can never match — it just times out. Ask the DOM directly instead.
const closed = (page) =>
  page.waitForFunction(() => {
    const s = document.getElementById('scrim');
    return !s || s.hidden;
  }, null, { timeout: 5000 });

async function signIn(ctx, email) {
  const page = await ctx.newPage();
  await page.addInitScript(RECORDER);
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  return page;
}

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  let DELEGATED = [];

  const roles = [
    ['manager', 'manager@example.test',
      ['/assign', '/map', '/review', '/manage', '/sites', '/dashboard', '/intake', '/calls']],
    ['rep', 'rep@example.test', ['/route', '/sites']],
    ['owner', 'owner@example.test', ['/dashboard', '/calls']],
    ['intake', 'intake@example.test', ['/intake']],
    ['caller', 'caller@example.test', ['/calls', '/sites']],
  ];

  for (const [role, email, paths] of roles) {
    const ctx = await browser.newContext();
    const page = await signIn(ctx, email);
    if (!DELEGATED.length) {
      DELEGATED = await delegatedSelectors(page);
      console.log(`      delegated selectors found in the shipped JS: ${DELEGATED.length}`);
    }
    page.on('console', (m) => {
      const t = m.text();
      if (m.type() === 'error' && !/tile|favicon|ERR_TUNNEL|net::/i.test(t)) {
        errors.push(`${role}: ${t}`);
      }
    });
    page.on('pageerror', (e) => errors.push(`${role}: ${e.message}`));

    for (const path of paths) {
      await page.goto(BASE + path, { waitUntil: 'networkidle' });
      await page.waitForTimeout(700);

      // walk every tab on the page, since most controls live inside one
      const tabs = await page.locator('nav.tabs button[data-view]').all();
      const views = tabs.length ? tabs : [null];
      for (const tab of views) {
        if (tab) {
          await tab.click();
          await page.waitForTimeout(900);
        }
        const name = tab ? await tab.getAttribute('data-view') : 'page';
        const dead = await deadControls(page, DELEGATED);
        dead.length
          ? bad(`${role} ${path} [${name}] has dead buttons`,
              dead.map((d) => `"${d.label}" (${d.why})`).join(', '))
          : ok(`${role} ${path} [${name}] every button is wired`);
      }
    }
    await ctx.close();
  }

  // --- dialogs must close, by button, by backdrop and by Escape -------------
  {
    const ctx = await browser.newContext();
    const page = await signIn(ctx, 'manager@example.test');
    await page.goto(BASE + '/sites', { waitUntil: 'networkidle' });
    await page.waitForSelector('.arow', { timeout: 15000 });

    const openSheet = async () => {
      if (await page.locator('#scrim:not([hidden])').count()) {
        await page.keyboard.press('Escape');
        await closed(page).catch(() => {});
      }
      await page.locator('.arow').first().click();
      await page.waitForSelector('#scrim:not([hidden])', { timeout: 8000 });
      await page.waitForTimeout(250);
    };

    await openSheet();
    const closer = page.locator('#sheet button', { hasText: /^Close$/ });
    if (await closer.count()) {
      await closer.first().click();
      await closed(page)
        .then(() => ok('the Close button on the site sheet works'))
        .catch(() => bad('the Close button on the site sheet did nothing'));
    } else {
      bad('no Close button on the site sheet');
      await page.keyboard.press('Escape');
    }

    await openSheet();
    await page.keyboard.press('Escape');
    await closed(page)
      .then(() => ok('Escape closes the dialog'))
      .catch(() => bad('Escape did not close the dialog'));

    await openSheet();
    await page.locator('#scrim').click({ position: { x: 8, y: 8 } });
    await closed(page)
      .then(() => ok('clicking outside closes the dialog'))
      .catch(() => bad('clicking the backdrop did not close the dialog'));

    await ctx.close();
  }

  // --- the preferences sheet, behind your own name in the header ----------
  {
    const ctx = await browser.newContext();
    const page = await signIn(ctx, 'manager@example.test');
    page.on('pageerror', (e) => errors.push(`prefs: ${e.message}`));
    await page.waitForSelector('#btnPrefs', { timeout: 10000 });
    await page.click('#btnPrefs');
    await page.waitForSelector('#pfTabs', { timeout: 8000 });
    await page.waitForTimeout(250);
    const dead = await deadControls(page, DELEGATED);
    dead.length
      ? bad('your settings has dead buttons', dead.map((d) => `"${d.label}"`).join(', '))
      : ok('every button in your settings is wired');
    const picks = await page.locator('#pfTabs label').count();
    picks > 0 ? ok('it lists the tabs you have', String(picks)) : bad('no tabs listed');
    await page.keyboard.press('Escape');
    await closed(page).then(() => ok('and it closes'))
      .catch(() => bad('your settings would not close'));
    await ctx.close();
  }

  // --- the manager's read-only view of the calling ------------------------
  // A manager cannot work the queue, so the page must land them somewhere
  // useful rather than on an empty tab they cannot fill.
  {
    const ctx = await browser.newContext();
    const page = await signIn(ctx, 'manager@example.test');
    page.on('pageerror', (e) => errors.push(`manager calls: ${e.message}`));
    await page.goto(BASE + '/calls', { waitUntil: 'networkidle' });
    await page.waitForSelector('#progress .stats', { timeout: 15000 });

    const tabs = await page.locator('.subnav .link[data-view]').allTextContents();
    // A manager reads the confirming list without being able to work it —
    // the three answers need calls:write, which is the caller's.
    JSON.stringify(tabs) === JSON.stringify(
      ['Progress', "Everyone's", 'Confirming tomorrow', 'Appointments'])
      ? ok('the manager gets progress, the log, confirmations and the bookings')
      : bad('wrong tabs for a manager', tabs.join(', '));

    await page.locator('#dialer').isVisible()
      ? bad('the manager was shown the dialer')
      : ok('and no dialer to work');

    // every tab they do have must render something
    for (const name of ["Everyone's", 'Appointments', 'Progress']) {
      await page.locator('.subnav .link', { hasText: name }).click();
      await page.waitForTimeout(600);
      const body = (await page.locator('main').innerText()).trim();
      body.length > 40 ? ok(`the ${name} tab renders`) : bad(`the ${name} tab came up empty`);
    }
    const dead = await deadControls(page, DELEGATED);
    dead.length
      ? bad('the progress view has dead buttons', dead.map((d) => `"${d.label}"`).join(', '))
      : ok('every button on the progress view is wired');
    await ctx.close();
  }

  // --- the dialer, whose buttons do not live in a sheet -------------------
  // The caller's screen logs most calls without opening a dialog at all, so
  // the audit has to walk its expanded form rather than wait for a scrim.
  {
    // The dialer only draws when the caller has practices on their list, and
    // their list is what a manager assigned them.
    assignToCaller();
    const ctx = await browser.newContext();
    const page = await signIn(ctx, 'caller@example.test');
    page.on('pageerror', (e) => errors.push(`caller: ${e.message}`));
    await page.goto(BASE + '/calls', { waitUntil: 'networkidle' });
    await page.waitForSelector('.dial', { timeout: 15000 });

    // the card itself, before anything is expanded
    const dialDead = await deadControls(page, DELEGATED);
    dialDead.length
      ? bad('the dialer has dead buttons',
          dialDead.map((d) => `"${d.label}" (${d.why})`).join(', '))
      : ok('every button on the dialer is wired');

    await page.click('[data-out="reached"]');
    await page.waitForSelector('#detail .f', { timeout: 8000 });
    await page.waitForTimeout(250);

    const dead = await deadControls(page, DELEGATED);
    dead.length
      ? bad('the call form has dead buttons', dead.map((d) => `"${d.label}" (${d.why})`).join(', '))
      : ok('every button in the call form is wired');

    // the day pills are labels wrapping checkboxes: clicking one must both
    // tick the box and light the pill
    const pill = page.locator('.daypick label').nth(1);
    if (await pill.count()) {
      await pill.click();
      await page.waitForTimeout(120);
      const ticked = await pill.locator('input').isChecked();
      const lit = await pill.evaluate((el) => el.classList.contains('on'));
      ticked && lit ? ok('a day pill ticks and lights up')
                    : bad('day pill out of step', `checked=${ticked} lit=${lit}`);
    } else {
      ok('this practice already has its days, so no pills were asked for');
    }

    // Cancel has to put the outcome buttons back, or the card is a dead end.
    await page.locator('#detail button', { hasText: /^Cancel/ }).first().click();
    await page.waitForTimeout(250);
    const restored = await page.locator('.outcomes').isVisible();
    const gone = await page.locator('#detail').isHidden();
    restored && gone ? ok('Cancel closes the form and restores the outcomes')
                     : bad('Cancel left the card stuck', `outcomes=${restored} formHidden=${gone}`);

    await ctx.close();
  }

  errors.length
    ? bad('javascript errors while clicking around', errors.slice(0, 4).join(' | '))
    : ok('no javascript errors anywhere');

  console.log(`\n────────────────────────────────\npassed ${PASS}   failed ${FAIL}`);
  await browser.close();
  process.exit(FAIL ? 1 : 0);
})();
