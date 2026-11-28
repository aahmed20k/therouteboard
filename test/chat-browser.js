// Messages, in a real browser, on a phone-sized screen — which is where it
// will actually be read: one hand, outside an office, in the sun.
//
// What is being checked is the shape of it rather than the words: one pane at
// a time, a thread that scrolls without the page scrolling, a composer that
// stays put, and a message that arrives on somebody else's screen without
// either of them reloading.

const { chromium } = require('playwright');
const { Client } = require('pg');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const PHONE = { width: 390, height: 844 };          // a plain modern phone

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(54)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(54)} ${extra}`));
const yes = (l, cond, extra = '') => (cond ? ok(l, extra) : bad(l, extra));
const is = (l, got, want) => (String(got) === String(want) ? ok(l, got) : bad(l, `got ${got} want ${want}`));

async function signIn(browser, email, viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errs = [];
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  page.on('weberror', (e) => errs.push(String(e.error())));
  await page.goto(`${BASE}/login`);
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await Promise.all([
    page.waitForURL(/\/(route|sites|dashboard|assign|calls|intake)/),
    page.click('#go'),
  ]);
  return { ctx, page, errs };
}

(async () => {
  const db = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', database: 'routeboard' });
  await db.connect();
  const msg0 = (await db.query('SELECT COALESCE(max(id),0) AS n FROM messages')).rows[0].n;
  const conv0 = (await db.query('SELECT COALESCE(max(id),0) AS n FROM conversations')).rows[0].n;
  const site = (await db.query('SELECT id, name FROM sites WHERE active ORDER BY id LIMIT 1')).rows[0];

  const browser = await chromium.launch();
  const rep = await signIn(browser, 'rep@example.test', PHONE);
  const caller = await signIn(browser, 'caller@example.test', PHONE);

  try {
    // ---- the list, on a phone -------------------------------------------
    await rep.page.goto(`${BASE}/chat`);
    await rep.page.waitForSelector('#threads .thread', { timeout: 20000 });
    ok('the list opens');
    is('the thread pane is out of the way',
      await rep.page.locator('#paneThread').isHidden(), true);

    // Nothing may scroll sideways on a phone. It is the single most common
    // way a page feels broken in the hand and fine on a desk.
    const wide = await rep.page.evaluate(() =>
      document.documentElement.scrollWidth > window.innerWidth + 1);
    is('nothing runs off the side of the screen', wide, false);

    // ---- opening a practice ---------------------------------------------
    await rep.page.goto(`${BASE}/chat?site=${site.id}`);
    await rep.page.waitForSelector('#composer', { timeout: 20000 });
    await rep.page.waitForFunction(
      () => (document.getElementById('tTitle').textContent || '').trim() !== '—',
      null, { timeout: 15000 }
    ).catch(() => {});
    ok('a practice thread opens straight from a link');
    const convId = Number(new URL(rep.page.url()).searchParams.get('c'));
    is('the list stands aside', await rep.page.locator('#paneList').isHidden(), true);
    const title = await rep.page.textContent('#tTitle');
    is('and it is the right practice', title.trim().slice(0, 12), site.name.slice(0, 12));

    // The composer is on screen without scrolling — a message box you have to
    // scroll to find is a message box nobody uses.
    const box = await rep.page.locator('#box').boundingBox();
    const inView = box && box.y + box.height <= PHONE.height + 1;
    inView ? ok('the box is on screen without scrolling', `${Math.round(box.y)}px`)
      : bad('the composer is below the fold', JSON.stringify(box));

    // iOS zooms the whole page when a field smaller than 16px is focused.
    const fontPx = await rep.page.evaluate(() =>
      parseFloat(getComputedStyle(document.getElementById('box')).fontSize));
    fontPx >= 16 ? ok('the box does not make a phone zoom in', `${fontPx}px`)
      : bad('font under 16px zooms on focus', `${fontPx}px`);

    // ---- saying something -----------------------------------------------
    await rep.page.fill('#box', 'Front desk says mornings only — worth a call first.');
    await rep.page.click('#send');
    await rep.page.waitForSelector('.msg .bubble', { timeout: 15000 });
    ok('a message appears in the thread');
    is('the box is empty again', await rep.page.inputValue('#box'), '');

    const mine = await rep.page.locator('.msg.mine').count();
    mine >= 1 ? ok('their own message sits on their side') : bad('no own-message styling');

    // ---- it reaches somebody else ---------------------------------------
    await caller.page.goto(`${BASE}/chat`);
    await caller.page.waitForSelector('#threads .thread', { timeout: 20000 });
    const unreadChip = await caller.page.locator('#threads .chip.unread').count();
    unreadChip >= 1 ? ok('the other person sees an unread mark')
      : bad('no unread mark on the list');
    const badge = await caller.page.locator('#btnMsgs #msgN').count();
    badge === 1 ? ok('and a count on the message icon') : bad('no count on the icon');
    // One list, no headings: the grouping into Everyone / People / Practices
    // cost more reading than it saved.
    const labels = await caller.page.locator('#threads .listlabel').count();
    labels === 0 ? ok('and the list is not split into groups')
      : bad('the list still has group headings');

    // The practice thread, not whichever row sorts first — the room is also
    // in this list and it is empty.
    await caller.page.click(`#threads .thread[data-open="${convId}"]`);
    await caller.page.waitForSelector('.msg .bubble', { timeout: 15000 });
    const seen = await caller.page.textContent('.msg .bubble');
    /Front desk/.test(seen) ? ok('they can read it', seen.slice(0, 30))
      : bad('message not visible to the other person', seen);

    await caller.page.waitForTimeout(600);
    const stillUnread = await caller.page.locator('#threads .chip.unread').count();
    is('and it stops being unread once read', stillUnread, 0);

    // ---- answering, and the first one seeing it --------------------------
    await caller.page.fill('#box', 'Thanks — I will try the back line tomorrow.');
    await caller.page.click('#send');
    await caller.page.waitForTimeout(400);
    // The other screen picks it up on its own, without a reload.
    await rep.page.waitForFunction(
      () => document.querySelectorAll('.msg .bubble').length >= 2,
      null, { timeout: 20000 }
    ).then(() => ok('the first screen picks it up without a reload'))
      .catch(() => bad('the thread did not refresh on its own'));

    // ---- back ------------------------------------------------------------
    await rep.page.click('#btnBack');
    await rep.page.waitForTimeout(300);
    is('back returns to the list', await rep.page.locator('#paneList').isHidden(), false);
    is('and the thread goes away', await rep.page.locator('#paneThread').isHidden(), true);

    // ---- the rule on the screen -----------------------------------------
    await rep.page.goto(`${BASE}/chat?site=${site.id}`);
    await rep.page.waitForSelector('.nopatients', { timeout: 15000 });
    const rule = await rep.page.textContent('.nopatients');
    /patient/i.test(rule) ? ok('the no-patients rule is under the box')
      : bad('nothing says the rule', rule);

    // ---- writing to one person -------------------------------------------
    await rep.page.goto(`${BASE}/chat`);
    await rep.page.waitForSelector('#btnNew', { timeout: 20000 });
    await rep.page.click('#btnNew');
    await rep.page.waitForSelector('[data-person]', { timeout: 15000 });
    ok('the team is offered straight away, with no typing');
    const callerId = (await db.query(
      "SELECT id FROM users WHERE role = 'caller' ORDER BY id LIMIT 1")).rows[0].id;
    await rep.page.click(`[data-person="${callerId}"]`);
    await rep.page.waitForSelector('#composer', { timeout: 15000 });
    const dmSub = await rep.page.textContent('#tSub');
    /just you two/i.test(dmSub) ? ok('and it says who can see it', dmSub.trim())
      : bad('nothing says a direct thread is private', dmSub);
    await rep.page.fill('#box', 'Still on for Blue Ash Thursday?');
    await rep.page.click('#send');
    await rep.page.waitForSelector('.msg.mine .bubble', { timeout: 15000 });
    ok('a direct message sends');

    // ---- it arrives without anybody reloading ----------------------------
    // The whole point of the heartbeat: the other screen was already open and
    // nobody touched it.
    await caller.page.goto(`${BASE}/chat`);
    await caller.page.waitForSelector('#threads .thread', { timeout: 20000 });
    await rep.page.fill('#box', 'And can you ring them first?');
    await rep.page.click('#send');
    await caller.page.waitForFunction(
      () => [...document.querySelectorAll('#threads .thread')]
        .some((r) => /ring them first/i.test(r.textContent)),
      null, { timeout: 60000 }
    ).then(() => ok('the list picks it up on its own, with no reload'))
      .catch(() => bad('the list never refreshed itself'));

    // ---- and a manager cannot see any of it ------------------------------
    const desk = await signIn(browser, 'manager@example.test', { width: 1280, height: 860 });
    await desk.page.goto(`${BASE}/chat`);
    await desk.page.waitForSelector('#threads .thread', { timeout: 20000 });
    const privy = await desk.page.evaluate(() =>
      [...document.querySelectorAll('#threads .thread')]
        .some((r) => /Blue Ash Thursday/i.test(r.textContent)));
    privy ? bad('a manager can see a private thread') : ok('a manager sees none of it');

    // ---- and on a desk ---------------------------------------------------
    await desk.page.click(`#threads .thread[data-open="${convId}"]`);
    await desk.page.waitForSelector('.msg .bubble', { timeout: 15000 });
    const both = await desk.page.evaluate(() => ({
      list: !document.getElementById('paneList').hidden,
      thread: !document.getElementById('paneThread').hidden,
    }));
    both.list && both.thread ? ok('on a desk both panes show at once')
      : bad('desk layout is still one pane', JSON.stringify(both));
    desk.errs.length ? bad('desk: console errors', desk.errs.join(' | ')) : ok('desk: no console errors');
    await desk.ctx.close();

    // ---- the Practice button opens the practice ------------------------
    //
    // It used to link to /sites?q=<name>, which is a search: the Sites tab
    // came up with the list filtered and nothing open, and the reader had to
    // find the practice they had just clicked on. The conversation knows
    // which practice it is about, and ?open= is what sites.js already honours.
    {
      // One conversation per practice — there is a unique index on it — so
      // this uses the one the suite has already been talking in rather than
      // making a second.
      const conv = (await db.query(
        "SELECT id FROM conversations WHERE kind = 'site' AND site_id = $1 LIMIT 1",
        [site.id])).rows[0];
      if (!conv) throw new Error('no practice conversation to check the link on');

      await rep.page.goto(`${BASE}/chat`, { waitUntil: 'networkidle' });
      await rep.page.waitForSelector('#threads .thread', { timeout: 20000 });
      const row = rep.page.locator(`#threads .thread[data-open="${conv.id}"]`).first();
      if (await row.count()) {
        await row.scrollIntoViewIfNeeded();
        await row.click();
        await rep.page.waitForTimeout(2000);
        // It is a button now, not a link. It used to navigate to
        // /sites?open=<id>, which opened the right practice and threw away
        // the conversation you were reading — and checking something said in
        // that conversation is the reason you tapped it. The sheet opens
        // here instead; see test/site-sheet.js.
        yes('the Practice button is not a link away from here',
          !(await rep.page.locator('#tOpen').getAttribute('href')));

        await rep.page.locator('#tOpen').click();
        await rep.page.waitForTimeout(3500);
        const sheet = rep.page.locator('.sheet, dialog[open]').first();
        const open = (await sheet.count()) > 0 && await sheet.isVisible().catch(() => false);
        yes('  and the practice sheet is actually open', open, rep.page.url());
        yes('  without leaving the conversation',
          new URL(rep.page.url()).pathname === '/chat', rep.page.url());
        yes('  with fields you can edit',
          (await rep.page.locator('.sheet input, dialog[open] input').count()) > 0);
      }
    }

    const errs = [...rep.errs, ...caller.errs];
    errs.length ? bad('console errors', errs.slice(0, 2).join(' | ')) : ok('no console errors');
  } finally {
    await db.query('DELETE FROM messages WHERE id > $1', [msg0]);
    await db.query('DELETE FROM conversations WHERE id > $1', [conv0]);
    await browser.close();
    await db.end();
  }

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})();
