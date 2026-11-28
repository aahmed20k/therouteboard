// What a rep and a manager actually see once a caller has booked something.
//
// The logic is covered by test/visitrules.test.js and test/appointments.sh.
// This is the last mile: a booking that reaches the route and then is not
// legible on the screen the rep is holding has not reached anybody. Two things
// have to be true on a phone at eight in the morning —
//
//   the rep can see that somebody is expecting them, and when, without
//   tapping into a detail sheet; and
//
//   the manager can see what a rule kept off the schedule, because a practice
//   that silently never gets scheduled is invisible for a quarter.
//
// Needs a running server and a database.

const { chromium } = require('playwright');
require('dotenv').config();
const db = require('../src/db');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DATE = '2026-11-11';   // a Wednesday

let pass = 0; let fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(54)} ${extra}`); pass += 1; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(54)} ${extra}`); fail += 1; };
const is = (m, got, want) => (JSON.stringify(got) === JSON.stringify(want)
  ? ok(m, JSON.stringify(got)) : bad(m, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`));

async function signIn(page, email) {
  await page.goto(`${BASE}/login`);
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await Promise.all([page.waitForURL((u) => !u.pathname.endsWith('/login')), page.click('#go')]);
}

let site = null;
async function setUp() {
  // The lowest-scoring practice with a map pin: if it is on a route, the
  // booking is the only thing that could have put it there.
  site = await db.one(`SELECT s.id, s.name, z.name AS zone FROM sites s JOIN zones z ON z.id=s.zone_id
    WHERE s.active AND s.lat IS NOT NULL ORDER BY s.opportunity_score ASC NULLS FIRST, s.id LIMIT 1`);
  await db.query('DELETE FROM calls WHERE site_id=$1', [site.id]);
  await db.query('DELETE FROM day_plans WHERE plan_date=$1', [DATE]);
  const caller = await db.one("SELECT id FROM users WHERE email='caller@example.test'");
  await db.query(
    `INSERT INTO calls (site_id, user_id, outcome, spoke_with, contact_role, next_action, appointment_at)
     VALUES ($1,$2,'reached','Donna','Office manager','Bring the OPAT one-pager',$3)`,
    [site.id, caller.id, `${DATE}T10:00:00-05:00`]
  );
}

async function tearDown() {
  await db.query('DELETE FROM calls WHERE site_id=$1', [site.id]);
  await db.query('DELETE FROM day_plans WHERE plan_date=$1', [DATE]);
  await db.query("UPDATE sites SET visit_policy='unknown' WHERE id=$1", [site.id]);
}

(async () => {
  await setUp();
  const browser = await chromium.launch();
  const errors = [];
  // A context each. One browser holds one session cookie, so signing the rep
  // in on a second page would quietly sign the manager out — and the next
  // thing the "manager" asked for would come back 403.
  const mgrCtx = await browser.newContext({ viewport: { width: 1100, height: 1000 } });
  const repCtx = await browser.newContext({ viewport: { width: 420, height: 950 } });
  for (const c of [mgrCtx, repCtx]) c.on('weberror', (e) => errors.push(String(e.error())));

  // A manager builds the rep's day, in the booked practice's own zone.
  const mgr = await mgrCtx.newPage();
  mgr.on('pageerror', (e) => errors.push(String(e)));
  await signIn(mgr, 'manager@example.test');
  const built = await mgr.evaluate(async ([zone, date]) => {
    const r = await fetch('/api/plan', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 2, zone, stops: 6, date }),
    });
    return r.status;
  }, [site.zone, DATE]);
  is('a route is built for the rep', built, 201);

  console.log('\n=== what the rep sees ===');
  const rep = await repCtx.newPage();
  rep.on('pageerror', (e) => errors.push(String(e)));
  await signIn(rep, 'rep@example.test');
  await rep.goto(`${BASE}/route?date=${DATE}`);
  await rep.waitForSelector('.spine', { timeout: 15000 });
  await rep.waitForTimeout(600);

  const blocks = await rep.locator('.appt').count();
  is('the booked stop is called out on the route', blocks >= 1, true);
  if (blocks) {
    const txt = (await rep.locator('.appt').first().textContent()).replace(/\s+/g, ' ').trim();
    is('it shows the time', /10:00/.test(txt), true);
    // Who, not just when. "Donna is expecting you" is what gets a rep past a
    // front desk; "you have an appointment" does not.
    is('and who is expecting them', /Donna/.test(txt), true);
    is('and their role', /Office manager/i.test(txt), true);
    // What the caller promised on the phone, so the rep does not turn up
    // without the thing that was promised.
    is('and what was promised on the call', /OPAT one-pager/.test(txt), true);
  }

  // The chip beside the name reads as certainty, not caution. "Appointment
  // only" next to "expected at 10:00" would warn a rep off the single safest
  // stop of their day.
  const card = rep.locator('.spine li', { has: rep.locator('.appt') }).first();
  const chips = (await card.locator('.chip').allTextContents()).map((t) => t.trim().toLowerCase());
  is('the chip states the appointment', chips.some((c) => /10:00 appointment/.test(c)), true);
  is('and does not also warn "appointment only"',
    chips.some((c) => c === 'appointment only'), false);

  console.log('\n=== what the manager sees when a rule holds a practice back ===');
  await db.query("UPDATE sites SET visit_policy='appointment' WHERE id=$1", [site.id]);
  await db.query('DELETE FROM calls WHERE site_id=$1', [site.id]);

  // The schedule builder moved to Assign when the manager's ten tabs became
  // four pages named after the job rather than the data, and then stopped
  // being a tab at all: laying out a stretch of days is the same decision as
  // assigning one, so it sits inside the routes tab under the single-day
  // controls. Nothing to click — it is on screen when the tab opens.
  await mgr.goto(`${BASE}/assign`);
  await mgr.waitForSelector('nav.tabs button[data-view="routes"]', { timeout: 15000 });
  await mgr.click('nav.tabs button[data-view="routes"]');
  await mgr.waitForSelector('#schPreview', { timeout: 15000 });
  // Fill the form the way a manager would.
  await mgr.selectOption('#schUser', { index: 1 }).catch(() => {});
  await mgr.fill('#schStart', '2026-11-09').catch(() => {});
  await mgr.click('#schPreview');
  await mgr.waitForFunction(
    () => /held back|days to create/i.test(document.getElementById('schResult').textContent || ''),
    null, { timeout: 30000 }
  ).catch(() => {});
  await mgr.waitForTimeout(500);

  const result = (await mgr.textContent('#schResult')).replace(/\s+/g, ' ');
  is('the preview reports what was held back', /held back, and why/i.test(result), true);
  is('naming the rule, not just a number',
    /appointment only, and none is booked/i.test(result), true);
  // A reason with no remedy is just a complaint. Each group says what to do.
  is('and what to do about it', /have a caller book a time/i.test(result), true);
  // Case-insensitively: a name stored in capitals is rendered in sentence
  // case, which is the same practice spelled the way a person would.
  is('the practice itself is named',
    result.toLowerCase().includes(site.name.slice(0, 18).toLowerCase()), true);

  const real = errors.filter((e) => !/Failed to load resource/.test(e));
  if (real.length) bad('no page errors', real.slice(0, 2).join(' | '));
  else ok('no page errors');

  await browser.close();
  await tearDown();
  await db.pool.end();
  console.log('──────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.log(`FAIL  the suite threw: ${e.message}`);
  try { await tearDown(); await db.pool.end(); } catch (x) { /* already closed */ }
  process.exit(1);
});
