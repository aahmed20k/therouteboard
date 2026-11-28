// What the reader did is still there after the screen refreshes itself.
//
// Every screen reloads on a timer — five seconds on the busy ones, thirty on
// the rest. That is right: a caller and a rep work the same practice at the
// same time and neither should have to pull to refresh. It is only right if
// the refresh puts back what it found, and the failure is nasty precisely
// because it is on a timer: the reader is mid-sentence, it is not their doing,
// and it happens again a few seconds later.
//
// The one that was reported: pressing "Show more" on Sites three times put 240
// rows on screen, and thirty seconds later there were 60. The refresh asked
// the server for one page from offset zero and assigned the answer over the
// list, so how far somebody had read — state, held nowhere but in the length
// of the last array — went with it.
//
// So each page here is given something a person would actually do, then left
// alone for longer than its own tick, and asked whether it still holds.
//
//   node test/refresh-keeps-state.js
//
// Needs the server on :3000 and a seeded database.

const { chromium } = require('playwright');

const BASE = process.env.RB_BASE || 'http://localhost:3000';
const PW = process.env.RB_PASSWORD || 'localtestpassword1';
const TICK = 5000;          // common.js TICK_MS
const SLOW = 30000;         // the every: 30000 screens

let pass = 0; let fail = 0;
const ok = (m, x = '') => { console.log(`ok    ${m.padEnd(52)} ${x}`); pass += 1; };
const bad = (m, x = '') => { console.log(`FAIL  ${m.padEnd(52)} ${x}`); fail += 1; };
const yes = (m, c, x = '') => (c ? ok(m, x) : bad(m, x));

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

// Waiting a fixed stretch rather than watching for a request. The point is to
// sit through at least one refresh of whichever kind the page uses, and a
// screen that quietly stopped refreshing would pass a cleverer wait.
const sitThrough = (page, ms) => page.waitForTimeout(ms + 1500);

async function run() {
  const browser = await chromium.launch();
  try {
    const { ctx, page } = await signIn(browser, 'manager@example.test');

    // ---- Sites: how far down the list you have read ---------------------
    await page.goto(`${BASE}/sites`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(2500);
    const rows = () => page.locator('#list .arow').count();

    const first = await rows();
    const more = page.locator('#more');
    if (await more.count()) {
      await more.click();
      await page.waitForTimeout(2500);
      const opened = await rows();
      yes('sites: "Show more" adds rows', opened > first, `${first} -> ${opened}`);

      await sitThrough(page, SLOW);
      const after = await rows();
      yes('sites: and they are still there after a refresh',
        after >= opened, `${opened} -> ${after}`);
    } else {
      ok('sites: nothing to show more of on this data', 'skipped');
      ok('', '');
    }

    // ---- Sites: what you typed into the search --------------------------
    await page.fill('#q', 'medical');
    await page.waitForTimeout(2000);
    await sitThrough(page, SLOW);
    yes('sites: the search box keeps what you typed',
      (await page.inputValue('#q')) === 'medical', await page.inputValue('#q'));
    await page.fill('#q', '');
    await page.waitForTimeout(1500);

    // ---- Dashboard: a foldout you opened --------------------------------
    await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(2500);
    const det = page.locator('details').first();
    if (await det.count()) {
      const wasOpen = await det.evaluate((d) => d.open);
      if (!wasOpen) await det.locator('summary').first().click();
      await page.waitForTimeout(800);
      yes('dashboard: a foldout opens', await det.evaluate((d) => d.open));
      await sitThrough(page, SLOW);
      yes('dashboard: and is still open after a refresh',
        await det.evaluate((d) => d.open));
    } else {
      ok('dashboard: no foldouts on this data', 'skipped');
      ok('', '');
    }

    // ---- Calendar: an event fits the day it is in -----------------------
    //
    // The week strip was drawing the wide `row` component — the one built for
    // the day sheet, with the time in a fixed 72px gutter — inside a column
    // about two hundred pixels across. The title got what was left, wrapped
    // one word per line, and ran out of the card. Nothing to do with
    // refreshing; it is here because this is the suite that opens a screen
    // and looks at it.
    await page.goto(`${BASE}/calendar`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(2500);
    const week = page.locator('button:has-text("Week"), [data-view="week"]').first();
    if (await week.count()) { await week.click(); await page.waitForTimeout(2500); }
    const spill = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll('.calcol .calev, .calcol .calrow').forEach((e) => {
        if (e.scrollWidth > e.clientWidth + 2) out.push(e.className.split(' ')[0]);
      });
      return out;
    });
    yes('calendar: nothing in a week column overflows it',
      spill.length === 0, spill.slice(0, 3).join(', '));

    // ---- Manage: which tab you are on -----------------------------------
    await page.goto(`${BASE}/manage`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(2500);
    const health = page.locator('nav.tabs button[data-view="health"]').first();
    if (await health.count()) {
      await health.click();
      await page.waitForTimeout(2000);
      const onHealth = async () => page.locator('nav.tabs button[data-view="health"]')
        .first().evaluate((el) => el.getAttribute('aria-current') === 'true');
      yes('manage: the Health tab is selected', await onHealth());
      await sitThrough(page, TICK);
      yes('manage: and is still selected after a refresh', await onHealth());
    } else {
      ok('manage: no tab strip found', 'skipped');
      ok('', '');
    }

    await ctx.close();

    // ---- Intake: how far down its list you have read --------------------
    const intake = await signIn(browser, 'intake@example.test');
    await intake.page.goto(`${BASE}/intake`, { waitUntil: 'networkidle' });
    await intake.page.waitForTimeout(2500);
    const iRows = () => intake.page.locator('#list .arow, #list tr, #list li').count();
    const iFirst = await iRows();
    const iMore = intake.page.locator('button.more, #more').first();
    if (await iMore.count()) {
      await iMore.click();
      await intake.page.waitForTimeout(1500);
      const iOpened = await iRows();
      yes('intake: "show more" adds rows', iOpened > iFirst, `${iFirst} -> ${iOpened}`);
      await sitThrough(intake.page, TICK);
      yes('intake: and they survive the refresh',
        (await iRows()) >= iOpened, `${iOpened} -> ${await iRows()}`);
    } else {
      ok('intake: nothing to show more of', 'skipped');
      ok('', '');
    }
    await intake.ctx.close();

    // ---- Calls: the screen does not jump out from under you -------------
    //
    // Calls refreshes every five seconds and two people work it at once, so
    // it is the screen where a reset is most expensive and most likely.
    const caller = await signIn(browser, 'caller@example.test');
    await caller.page.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await caller.page.waitForTimeout(2500);
    const before = await caller.page.evaluate(() => window.scrollY);
    await caller.page.evaluate(() => window.scrollBy(0, 400));
    await caller.page.waitForTimeout(600);
    const scrolled = await caller.page.evaluate(() => window.scrollY);
    if (scrolled > before + 100) {
      await sitThrough(caller.page, TICK);
      const after = await caller.page.evaluate(() => window.scrollY);
      yes('calls: the page does not scroll back to the top',
        after > before + 100, `${scrolled} -> ${after}`);
    } else {
      ok('calls: page too short to scroll on this data', 'skipped');
    }
    await caller.ctx.close();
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
