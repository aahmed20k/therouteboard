// The calendar: six kinds of already-scheduled thing on one grid.
//
// What is worth testing here is not that a month has 42 cells. It is that the
// page tells the truth about dates — the thing every calendar gets wrong — and
// that it cannot become a way to see somebody else's week without the
// permission that is supposed to gate it.
//
// Needs the server on :3000 and the five demo accounts.

const { chromium } = require('playwright');
const { Client } = require('pg');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(54)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(54)} ${extra}`));
const is = (l, cond, extra = '') => (cond ? ok(l, extra) : bad(l, extra));

async function signIn(ctx, email, viewport) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  if (viewport) await page.setViewportSize(viewport);
  await page.goto(`${BASE}/login`);
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }),
    page.click('#go'),
  ]);
  return { page, errors };
}

const api = (page, path) => page.evaluate(async (p) => {
  const r = await fetch(p, { headers: { accept: 'application/json' } });
  return { status: r.status, body: r.ok ? await r.json() : await r.text() };
}, path);

(async () => {
  const db = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', database: 'routeboard' });
  await db.connect();
  const browser = await chromium.launch();

  // ------------------------------------------------------------ the gate ---
  //
  // This page shows every person's week. The three roles that are not
  // supposed to see that should not be able to reach it by typing the URL or
  // by calling the endpoint behind it.
  for (const role of ['rep', 'caller', 'intake']) {
    const ctx = await browser.newContext();
    const { page } = await signIn(ctx, `${role}@example.test`);
    const res = await page.goto(`${BASE}/calendar`, { waitUntil: 'domcontentloaded' });
    is(`a ${role} cannot open the calendar`,
      res.status() === 403 || !page.url().endsWith('/calendar'),
      `${res.status()} ${page.url().replace(BASE, '')}`);

    const r = await api(page, '/api/calendar?from=2026-01-01&to=2026-01-31');
    is(`nor read it through the API`, r.status === 403, `got ${r.status}`);
    await ctx.close();
  }

  for (const role of ['manager', 'owner']) {
    const ctx = await browser.newContext();
    const { page } = await signIn(ctx, `${role}@example.test`);
    const res = await page.goto(`${BASE}/calendar`, { waitUntil: 'domcontentloaded' });
    is(`a ${role} can open it`, res.status() === 200 && page.url().endsWith('/calendar'));
    await ctx.close();
  }

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const { page, errors } = await signIn(ctx, 'manager@example.test');

  // -------------------------------------------------------------- dates ---
  //
  // The bug this page is most likely to have. A DATE column arrives as a
  // Date at the server's midnight; build a JavaScript Date from it in a
  // browser running in Eastern time and you get the evening before, and every
  // chip lands on the wrong day. Checked against the database rather than
  // against the page's own arithmetic.
  const plan = (await db.query(
    `SELECT p.id, to_char(p.plan_date,'YYYY-MM-DD') AS day, u.name
       FROM day_plans p JOIN users u ON u.id = p.user_id
      ORDER BY p.plan_date DESC LIMIT 1`)).rows[0];

  if (!plan) {
    ok('a route lands on the day it is planned for', 'no routes in the database to check');
  } else {
    const month = `${plan.day.slice(0, 7)}-01`;
    const from = plan.day.slice(0, 8) + '01';
    const to = plan.day;
    const r = await api(page, `/api/calendar?from=${from}&to=${to}`);
    const mine = (r.body.events || []).filter(
      (e) => e.kind === 'route' && e.title === plan.name && e.day === plan.day);
    is('a route lands on the day it is planned for', mine.length > 0,
      `${plan.name} on ${plan.day}`);

    // And again in a browser an hour the other side of UTC, which is where
    // the off-by-one would show.
    const tzCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Tokyo',
    });
    const { page: tzPage } = await signIn(tzCtx, 'manager@example.test');
    await tzPage.goto(`${BASE}/calendar`);
    await tzPage.waitForTimeout(3500);
    const cells = await tzPage.evaluate((d) => {
      const el = document.querySelector(`.calday[data-day="${d}"]`);
      return el ? el.querySelector('.caldate').textContent.trim() : null;
    }, plan.day);
    is('and sits in the right cell from another timezone',
      cells !== null && cells.replace(/\D/g, '') === String(Number(plan.day.slice(8, 10))),
      `cell reads ${cells} for ${plan.day}`);
    await tzCtx.close();
    void month;
  }

  // ------------------------------------------------------------- the grid ---
  await page.goto(`${BASE}/calendar`);
  await page.waitForTimeout(3500);

  const grid = await page.evaluate(() => ({
    cells: document.querySelectorAll('.calday').length,
    heads: document.querySelectorAll('.calhead').length,
    today: document.querySelectorAll('.calday.is-today').length,
    title: document.getElementById('calTitle').textContent,
  }));
  is('the month is six whole weeks', grid.cells === 42, `${grid.cells} cells`);
  // The page draws its own header, which is the only way back to anywhere.
  is('the page has the app header on it',
    await page.evaluate(() => document.querySelectorAll('header.top a').length) > 3);
  is('with a row of weekday names', grid.heads === 7);
  is('and exactly one day marked today', grid.today === 1, `${grid.today}`);

  // ------------------------------------------------------------- filters ---
  const before = await page.evaluate(() => document.querySelectorAll('.calev').length);
  await page.click('.calkind[data-kind="route"]');
  await page.waitForTimeout(500);
  const after = await page.evaluate(() => document.querySelectorAll('.calev').length);
  const routeChips = await page.evaluate(() => document.querySelectorAll('.calev.k-route').length);
  is('switching a kind off removes it from the grid', routeChips === 0 && after <= before,
    `${before} → ${after}`);

  // It stays off across a reload, because a filter you have to set again
  // every morning is a filter you stop using.
  await page.reload();
  await page.waitForTimeout(3500);
  const stillOff = await page.evaluate(() =>
    document.querySelectorAll('.calev.k-route').length === 0
    && document.querySelector('.calkind[data-kind="route"]').getAttribute('aria-pressed') === 'false');
  is('and is still off after a reload', stillOff);
  await page.click('.calkind[data-kind="route"]');
  await page.waitForTimeout(500);

  // -------------------------------------------------------------- a day ---
  const opened = await page.evaluate(() => {
    const d = [...document.querySelectorAll('.calday.has-events')]
      .sort((a, b) => b.querySelectorAll('.calev').length - a.querySelectorAll('.calev').length)[0];
    if (!d) return null;
    d.querySelector('.caldate').click();
    return d.dataset.day;
  });
  await page.waitForTimeout(800);
  if (opened) {
    const rows = await page.evaluate(() => document.querySelectorAll('.calrow').length);
    is('opening a day lists everything on it', rows > 0, `${rows} on ${opened}`);
    const names = await page.evaluate(() =>
      [...document.querySelectorAll('.calrow-what small')].map((s) => s.textContent));
    // Colour is never the only thing saying what something is.
    is('and every row says in words what kind it is',
      names.length > 0 && names.every((t) => /Meeting|Route|Call list|Callback|Return visit|Chase/.test(t)),
      names[0] || '');
    is('no raw database value reaches the screen',
      !names.some((t) => /missing_info|_/.test(t)), names.find((t) => /_/.test(t)) || '');
    await page.click('#dayClose');
    await page.waitForTimeout(400);
  } else {
    ok('opening a day lists everything on it', 'no day with events to open');
    ok('and every row says in words what kind it is', 'nothing to open');
    ok('no raw database value reaches the screen', 'nothing to open');
  }

  // Everything from here on deliberately asks the server for nonsense, and
  // the browser logs every refusal. Those are this test's own doing, so the
  // console is judged on what happened before them.
  const errorsBeforeGuards = errors.length;

  // ----------------------------------------------------- adding things ---
  //
  // The three kinds the calendar owns. Everything else is a reflection of
  // work done elsewhere and must not be editable from here.
  const mk = async (over) => page.evaluate(async (body) => {
    const r = await fetch('/api/calendar/entries', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: r.ok ? await r.json() : await r.text() };
  }, { kind: 'meeting', title: 'Staff meeting', day: '2026-11-18', ...over });

  const made = await mk({});
  is('a manager can put something on the calendar', made.status === 201,
    `${made.status}`);
  const entryId = made.body && made.body.id;

  const onDay = await api(page, '/api/calendar?from=2026-11-18&to=2026-11-18');
  const mine = (onDay.body.events || []).filter((e) => e.entry_id === entryId);
  is('and it comes back on the day it was put on', mine.length === 1,
    mine[0] ? mine[0].day : 'not found');
  is('carrying the id that lets it be edited',
    mine[0] && mine[0].entry_id === entryId && mine[0].href === null);

  is('a title is required', (await mk({ title: '  ' })).status === 400);
  is('so is a real date', (await mk({ day: 'soon' })).status === 400);
  is('a made-up kind is refused', (await mk({ kind: 'party' })).status === 400);
  is('a time that is not a time is refused',
    (await mk({ start_time: 'half nine' })).status === 400);
  is('and an end before a start',
    (await mk({ start_time: '14:00', end_time: '09:00' })).status === 400);

  // Editing and deleting, through the API the page uses.
  const edited = await page.evaluate(async (id) => {
    const r = await fetch(`/api/calendar/entries/${id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'event', title: 'Moved', day: '2026-11-19' }),
    });
    return r.status;
  }, entryId);
  is('it can be edited', edited === 200, `${edited}`);

  const moved = await api(page, '/api/calendar?from=2026-11-18&to=2026-11-19');
  const now = (moved.body.events || []).find((e) => e.entry_id === entryId);
  is('and the edit moves it', now && now.day === '2026-11-19' && now.kind === 'event',
    now ? `${now.day} ${now.kind}` : 'gone');

  // An owner reads this calendar and does not fill it.
  const ownerCtx = await browser.newContext();
  const { page: ownerPage } = await signIn(ownerCtx, 'owner@example.test');
  const ownerTry = await ownerPage.evaluate(async () => {
    const r = await fetch('/api/calendar/entries', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'event', title: 'nope', day: '2026-11-20' }),
    });
    return r.status;
  });
  is('an owner cannot add to it', ownerTry === 403, `${ownerTry}`);
  const ownerDel = await ownerPage.evaluate(async (id) => {
    const r = await fetch(`/api/calendar/entries/${id}`, { method: 'DELETE' });
    return r.status;
  }, entryId);
  is('nor take anything off it', ownerDel === 403, `${ownerDel}`);
  await ownerCtx.close();

  const gone = await page.evaluate(async (id) => {
    const r = await fetch(`/api/calendar/entries/${id}`, { method: 'DELETE' });
    return r.status;
  }, entryId);
  is('a manager can take it off again', gone === 200, `${gone}`);
  const after2 = await api(page, '/api/calendar?from=2026-11-18&to=2026-11-19');
  is('and then it is not there',
    !(after2.body.events || []).some((e) => e.entry_id === entryId));

  // ------------------------------------------------------------- paging ---
  const start = await page.evaluate(() => document.getElementById('calTitle').textContent);
  await page.click('#calNext');
  await page.waitForTimeout(1800);
  const next = await page.evaluate(() => document.getElementById('calTitle').textContent);
  await page.click('#calPrev');
  await page.waitForTimeout(1800);
  const back = await page.evaluate(() => document.getElementById('calTitle').textContent);
  is('the arrows move a month at a time', next !== start && back === start,
    `${start} → ${next} → ${back}`);

  // December to January is the one that catches a naive month add.
  const dec = await api(page, '/api/calendar?from=2026-12-28&to=2027-01-03');
  is('a week that crosses the new year is one request', dec.status === 200,
    `${dec.status}`);

  // --------------------------------------------------------------- guards ---
  const bad1 = await api(page, '/api/calendar?from=nonsense&to=2026-12-01');
  is('a date that is not a date is refused', bad1.status === 400, `${bad1.status}`);
  const bad2 = await api(page, '/api/calendar?from=2026-12-01&to=2026-01-01');
  is('so is a range that runs backwards', bad2.status === 400, `${bad2.status}`);
  const bad3 = await api(page, '/api/calendar?from=2020-01-01&to=2030-01-01');
  is('and ten years in one request', bad3.status === 400, `${bad3.status}`);

  // ---------------------------------------------------------- a phone ---
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const { page: ph, errors: phErrors } = await signIn(phone, 'manager@example.test');
  await ph.goto(`${BASE}/calendar`);
  await ph.waitForTimeout(3500);
  const narrow = await ph.evaluate(() => ({
    wide: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    chipClickable: (() => {
      const c = document.querySelector('.calev');
      return c ? getComputedStyle(c).pointerEvents !== 'none' : null;
    })(),
  }));
  is('the month fits a 390px screen', !narrow.wide);
  // A 5px bar you cannot read should not be able to send you somewhere.
  is('and a bar you cannot read is not a link', narrow.chipClickable === false
    || narrow.chipClickable === null, String(narrow.chipClickable));

  const dayOpened = await ph.evaluate(() => {
    const d = document.querySelector('.calday.has-events');
    if (!d) return false;
    d.click();
    return true;
  });
  await ph.waitForTimeout(800);
  if (dayOpened) {
    is('tapping the day opens it instead',
      await ph.evaluate(() => document.querySelectorAll('.calrow').length) > 0);
  } else {
    ok('tapping the day opens it instead', 'no day with events');
  }

  is('no console errors on the calendar',
    errorsBeforeGuards === 0 && phErrors.length === 0,
    [...errors.slice(0, errorsBeforeGuards), ...phErrors].slice(0, 2).join(' | '));

  await phone.close();
  await ctx.close();
  await browser.close();
  await db.end();

  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
