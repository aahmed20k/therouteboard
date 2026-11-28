// The screen keeps itself current.
//
// Everything in this app is somebody else's work arriving: a manager adds two
// stops to a route a rep is already driving, a caller logs the practice a rep
// is about to walk into, a referral lands while the manager is looking at the
// dashboard. Until the heartbeat, the only way to see any of it was to pull
// down and reload — so the screen in front of you was right for about as long
// as you had been looking at it.
//
// Three things worth pinning down, because each one is a way this could be
// technically working and still wrong:
//
//   it arrives            a page with nobody touching it catches up
//   it waits while typing a refresh that redraws a half-filled form is worse
//                         than a stale page
//   it stops when hidden  a phone in a pocket polls nothing
//
// The heartbeat is 30s, so the waits here are generous on purpose.

const { chromium } = require('playwright');
const { Client } = require('pg');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(54)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(54)} ${extra}`));

async function signIn(browser, email) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  await page.goto(`${BASE}/login`);
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await Promise.all([
    page.waitForURL(/\/(route|sites|dashboard|calls|intake|assign)/),
    page.click('#go'),
  ]);
  return { ctx, page, errs };
}

(async () => {
  const db = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', database: 'routeboard' });
  await db.connect();
  const rep = (await db.query("SELECT id FROM users WHERE role='rep' ORDER BY id LIMIT 1")).rows[0].id;
  const site = (await db.query(
    'SELECT id, name FROM sites WHERE active ORDER BY id DESC LIMIT 1')).rows[0];
  const plan0 = (await db.query('SELECT COALESCE(max(id),0) AS n FROM day_plans')).rows[0].n;

  const browser = await chromium.launch();
  const r = await signIn(browser, 'rep@example.test');
  try {
    // A route with one stop on it, built before the rep is looking.
    //
    // The day comes from the database in the business timezone, the same way
    // the app works it out. A round trip through toLocaleString lands on the
    // wrong date for the last few hours of every evening, which is exactly
    // when somebody would be running this.
    const day = (await db.query(
      "SELECT to_char(now() AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS d")).rows[0].d;
    await db.query('DELETE FROM day_plans WHERE user_id = $1 AND plan_date = $2', [rep, day]);
    const plan = (await db.query(
      `INSERT INTO day_plans (user_id, plan_date, created_by) VALUES ($1,$2,$1) RETURNING id`,
      [rep, day])).rows[0].id;
    await db.query(
      `INSERT INTO plan_stops (plan_id, site_id, seq, status) VALUES ($1,$2,1,'pending')`,
      [plan, site.id]
    );

    await r.page.goto(`${BASE}/route`);
    await r.page.waitForSelector('.upnext, #list .qrow, #body', { timeout: 20000 });
    await r.page.waitForTimeout(1500);
    const before = await r.page.evaluate(() => document.body.innerText);
    ok('the rep opens their route');

    // The manager adds a second stop. Nobody touches the rep's phone.
    const other = (await db.query(
      'SELECT id, name FROM sites WHERE active AND id <> $1 ORDER BY id DESC LIMIT 1',
      [site.id])).rows[0];
    await db.query(
      `INSERT INTO plan_stops (plan_id, site_id, seq, status) VALUES ($1,$2,2,'pending')`,
      [plan, other.id]
    );

    // Case-insensitively: most of this book is stored in capitals from a
    // billing extract, and the screen renders those in sentence case so a
    // fifty-character name is readable. What is on screen is the same
    // practice, spelled the way a person would spell it.
    const needle = other.name.slice(0, 16).toLowerCase();
    await r.page.waitForFunction(
      (want) => document.body.innerText.toLowerCase().includes(want),
      needle, { timeout: 70000 }
    ).then(() => ok('the new stop arrives without a reload', other.name.slice(0, 24)))
      .catch(() => bad('the route never refreshed itself'));
    before.toLowerCase().includes(needle)
      ? bad('that stop was already on screen — the test proved nothing')
      : ok('and it was not there a moment ago');

    // While somebody is typing, the screen holds still. A refresh that wipes
    // a half-written note is the reason people stop trusting an app.
    const held = await r.page.evaluate(async () => {
      const box = document.createElement('textarea');
      box.id = 'typingProbe';
      document.body.appendChild(box);
      box.focus();
      // eslint-disable-next-line no-undef
      return typeof typingNow === 'function' ? typingNow() : null;
    });
    held === true ? ok('a focused field holds the refresh off')
      : bad('typing does not pause the refresh', String(held));
    await r.page.evaluate(() => document.getElementById('typingProbe')?.remove());

    // And nothing at all happens while the app is in a pocket.
    const idle = await r.page.evaluate(async () => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      let ran = 0;
      // eslint-disable-next-line no-undef
      live(() => { ran += 1; });
      // eslint-disable-next-line no-undef
      await runTicks();
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      return ran;
    });
    idle === 0 ? ok('a hidden tab polls nothing')
      : bad('the page kept polling while hidden', String(idle));

    r.errs.length ? bad('console errors', r.errs.slice(0, 2).join(' | '))
      : ok('no console errors');
  } finally {
    await db.query('DELETE FROM day_plans WHERE id > $1', [plan0]);
    await r.ctx.close();
    await browser.close();
    await db.end();
  }

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})();
