// A screen that never redraws is not the goal. A screen that redraws only
// when something changed is.
//
// Every page refreshes itself every five seconds, and nearly every one of
// those refreshes used to tear the page down and build it again byte for
// byte identical — measured at twelve rebuilds in two ticks on the intake
// screen. That is what the flicker was, and it took the caret out of inputs
// and restarted every animation along with it.
//
// setHTML and setText in common.js skip a redraw when the markup has not
// changed, which removes all of that. The risk they introduce is the exact
// opposite failure and a worse one: a screen that has gone stale and does not
// know it. So this suite changes something in the database behind a live page
// and insists the page catches up on its own, without a reload.
//
// Needs the server on :3000 and the demo accounts.

const { chromium } = require('playwright');
const { Client } = require('pg');
const { assignToCaller } = require('./assign-caller');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const TICK = 5000;

let pass = 0, fail = 0;
const ok = (l, x = '') => (pass++, console.log(`ok    ${l.padEnd(58)} ${x}`));
const bad = (l, x = '') => (fail++, console.log(`FAIL  ${l.padEnd(58)} ${x}`));
const is = (l, c, x = '') => (c ? ok(l, x) : bad(l, x));

async function signIn(ctx, email) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (/Failed to load resource|ERR_TUNNEL|ERR_NAME_NOT_RESOLVED/.test(m.text())) return;
    errors.push(`console: ${m.text()}`);
  });
  await page.goto(`${BASE}/login`);
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }),
    page.click('#go'),
  ]);
  return { page, errors };
}

/** Wait for the page to catch up on its own — no reload, no interaction. */
const catchesUp = (page, sel, re, ms = TICK * 3) => page
  .waitForFunction(([s, src]) => {
    const el = document.querySelector(s);
    return !!el && new RegExp(src).test(el.innerText);
  }, [sel, re.source], { timeout: ms, polling: 400 })
  .then(() => true).catch(() => false);

(async () => {
  const db = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', database: 'routeboard' });
  await db.connect();
  const browser = await chromium.launch();
  const caller = (await db.query("SELECT id FROM users WHERE role='caller' ORDER BY id LIMIT 1")).rows[0];
  // A caller's queue is the list they were given, and the suite that runs
  // before this one clears its own assignments on the way out. Without a list
  // there is no dialer, and this suite is about what a live dialer does.
  assignToCaller(25);

  // ------------------------------------------------- it still catches up ---
  console.log('=== a screen left open notices a change ===');
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const { page, errors } = await signIn(ctx, 'caller@example.test');
    await page.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#dialer', { timeout: 15000 });

    // Rename the practice that is on screen. Nobody touches the browser.
    const siteId = Number(await page.$eval('#dialer', (e) => e.dataset.site));
    const was = (await db.query('SELECT name FROM sites WHERE id=$1', [siteId])).rows[0].name;
    const marker = `Zzz Live Check ${Date.now() % 100000}`;
    await db.query('UPDATE sites SET name=$1 WHERE id=$2', [marker, siteId]);
    is('the dialer picks up a change it was not told about',
      await catchesUp(page, '#dialer', new RegExp(marker.replace(/ /g, '\\s+'), 'i')),
      marker);
    await db.query('UPDATE sites SET name=$1 WHERE id=$2', [was, siteId]);
    // Still the same practice? The card can move on its own — a call-back
    // hour coming round re-sorts the queue under it — and "the name did
    // not change back" and "you are looking at a different practice" are
    // different failures with the same symptom. This asked only the first
    // one and failed intermittently in a way that told nobody anything.
    const stillOn = Number(await page.$eval('#dialer', (e) => e.dataset.site));
    if (stillOn !== siteId) {
      is('and goes back when it changes back', false,
        `the dialer moved to site ${stillOn} while we watched`);
    } else {
      is('and goes back when it changes back',
        await catchesUp(page, '#dialer', new RegExp(was.slice(0, 14).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')));
    }

    // The counter is text, not markup — setText has the same risk.
    const before = await page.$eval('#shift', (e) => e.innerText);
    is('the shift line is on screen', /left/.test(before), before.trim());

    is('no console errors while it sat there', errors.length === 0, errors.join(' | '));
    await ctx.close();
  }

  // ----------------------------------------------- and it does not thrash --
  console.log('\n=== and it leaves the page alone when nothing changed ===');
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const { page } = await signIn(ctx, 'intake@example.test');
    await page.goto(`${BASE}/intake`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1500);

    // Count subtree teardowns across three ticks, the same way the screen
    // would experience them.
    await page.evaluate(() => {
      window.__n = 0;
      for (const el of document.querySelectorAll('[id]')) {
        if (!el.children.length) continue;
        new MutationObserver((recs) => {
          if (recs.some((r) => r.removedNodes.length)) window.__n += 1;
        }).observe(el, { childList: true, subtree: true });
      }
    });
    await page.waitForTimeout(TICK * 3 + 500);
    const n = await page.evaluate(() => window.__n);
    is('three refreshes rebuild nothing', n === 0, `${n} rebuild(s)`);
    await ctx.close();
  }

  // ----------------------------------------------------- what it protects --
  console.log('\n=== what the rebuilds were costing ===');
  {
    // The reason this matters: a rebuild takes the caret out of whatever the
    // person was typing. The caller's own screen has a form inside the region
    // that redraws, and a caller typing a note while a refresh lands used to
    // lose it mid-word.
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const { page } = await signIn(ctx, 'caller@example.test');
    await page.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#dialer', { timeout: 15000 });
    await page.click('[data-out="reached"]');
    await page.waitForSelector('#detail:not([hidden])', { timeout: 8000 });

    const note = await page.$('#cNote, #detail textarea, #detail input[type=text]');
    if (!note) { ok('no form on this card to type into', 'skipped'); } else {
      await note.click();
      await note.type('half a sentence');
      await page.waitForTimeout(TICK * 2 + 800);   // sit through two refreshes
      const kept = await note.inputValue();
      const focused = await page.evaluate(() => {
        const a = document.activeElement;
        return !!a && (a.id === 'cNote' || a.tagName === 'TEXTAREA' || a.type === 'text');
      });
      is('a half-typed note survives two refreshes', kept === 'half a sentence', JSON.stringify(kept));
      is('and the caret is still in it', focused);
    }
    await ctx.close();
  }

  // ----------------------------------------------- the one that went blank -
  console.log('\n=== the caller list no longer empties itself ===');
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const { page } = await signIn(ctx, 'caller@example.test');
    await page.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1500);
    await page.evaluate(() => {
      window.__blank = 0;
      const el = document.getElementById('list');
      new MutationObserver(() => {
        if (el.children.length === 0) window.__blank += 1;
      }).observe(el, { childList: true });
    });
    await page.waitForTimeout(TICK * 2 + 800);
    const blanks = await page.evaluate(() => window.__blank);
    is('it never goes empty mid-refresh', blanks === 0, `${blanks} blank frame(s)`);

    // Switching views is the one time it should clear first: the rows under
    // the old heading are about a different list.
    await page.click('.subnav .link[data-view="appts"]');
    await page.waitForTimeout(1200);
    const head = await page.$eval('#listHead', (e) => e.innerText);
    is('switching view changes the heading', /Appointments/i.test(head), head);
    await ctx.close();
  }

  // ------------------------------------- the page must not change height --
  //
  // A second kind of flicker, and one that a teardown counter cannot see.
  // Nothing was being rebuilt: the Progress panel was simply hidden at the
  // start of every refresh, the figures were fetched, and renderProgress put
  // it back. Twice every five seconds the page lost a screenful of height and
  // got it back — six layout shifts in three ticks, and the scroll position
  // thrown from 412 down to 0 and back up, because a page with nothing in it
  // has nowhere to be scrolled to.
  //
  // So this watches what a person actually perceives: the document getting
  // shorter, and the scroll moving on its own. A refresh must do neither.
  console.log('\n=== a refresh moves nothing on the page ===');
  for (const [who, path, view] of [
    ['manager@example.test', '/calls', 'progress'],
    ['manager@example.test', '/dashboard', null],
    ['caller@example.test', '/calls', null],
  ]) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const { page } = await signIn(ctx, who);
    await page.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1500);
    if (view) {
      const btn = page.locator(`[data-view="${view}"]`).first();
      if (await btn.isVisible().catch(() => false)) await btn.click();
      await page.waitForTimeout(2000);
    }
    const where = `${path}${view ? ' · ' + view : ''}`;

    // Scrolled down, because a collapse below the fold is invisible from the
    // top and the scroll only has somewhere to fall from if it is not at 0.
    await page.evaluate(() => window.scrollTo(0, Math.min(400, document.body.scrollHeight / 3)));
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      // The browser's own measure of content moving on screen. It is what
      // caught this: a panel hidden and shown again shifts everything below
      // it twice per refresh, while the page's total height barely changes
      // and nothing is added or removed, so neither a height check nor a
      // teardown counter sees it. A person does.
      window.__shift = [];
      window.__scrolled = [];
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (!e.hadRecentInput && e.value > 0.0005) window.__shift.push(Number(e.value.toFixed(4)));
        }
      }).observe({ type: 'layout-shift', buffered: false });
      let last = window.scrollY;
      window.__t = setInterval(() => {
        if (Math.abs(window.scrollY - last) > 4) {
          window.__scrolled.push(`${last}->${window.scrollY}`);
          last = window.scrollY;
        }
      }, 100);
    });
    await page.waitForTimeout(TICK * 2 + 900);
    const r = await page.evaluate(() => {
      clearInterval(window.__t);
      return { shift: window.__shift, moved: window.__scrolled };
    });
    is(`${where}: nothing on it moves`, r.shift.length === 0,
      r.shift.length ? `${r.shift.length} shift(s): ${r.shift.join(', ')}` : '');
    is(`${where}: and the scroll stays where it was`, r.moved.length === 0,
      r.moved.join(' | '));
    await ctx.close();
  }

  await browser.close();
  await db.end();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})();
