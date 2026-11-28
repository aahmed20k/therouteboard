// Correcting a practice from the screen a manager actually uses.
//
// test/corrections.js covers the endpoints and the thing that matters most —
// that a correction survives the next spreadsheet. This is the other half:
// whether the boxes are reachable, whether saving them sends what the person
// typed, and whether the row they corrected shows the new value afterwards.
//
// One behaviour here is worth its own assertion and is not obvious. The
// correction boxes sit in a folded section, so they are in the DOM whether or
// not anybody opened it, and the form posts all of them on every save. If the
// server treated that as six edits, saving a tier would claim the name and the
// address as hand-corrected and the importer would stop updating that practice
// for good. So: change the tier only, and check nothing else was claimed.
//
// Needs the server on :3000 and the demo accounts.
//
//   node test/corrections-browser.js

require('dotenv').config();
const { chromium } = require('playwright');
const db = require('../src/db');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
let PASS = 0, FAIL = 0;

const ok = (l, x = '') => (PASS++, console.log(`ok    ${l.padEnd(58)} ${x}`));
const bad = (l, x = '') => (FAIL++, console.log(`FAIL  ${l.padEnd(58)} ${x}`));
const is = (l, want, got) =>
  (String(want) === String(got) ? ok(l, got) : bad(l, `got "${got}" want "${want}"`));
const yes = (l, cond, x = '') => (cond ? ok(l, x) : bad(l, x));

async function signIn(page, email) {
  await page.goto(`${BASE}/login`);
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }),
    page.click('#go'),
  ]);
}

const openPractice = async (page, id) => {
  await page.goto(`${BASE}/sites?open=${id}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#sheet h3', { timeout: 15000 });
};

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (/Failed to load resource|ERR_/.test(m.text())) return;
    errors.push(`console: ${m.text()}`);
  });

  const site = await db.one(
    `SELECT id FROM sites WHERE active AND n_providers > 2 AND addr IS NOT NULL
      ORDER BY n_providers DESC, id LIMIT 1`);
  const SITE = site.id;

  await signIn(page, 'manager@example.test');

  // -------------------------------------------- the correction boxes are --
  console.log('=== the boxes are where a manager can find them ===');
  {
    await openPractice(page, SITE);
    const fold = page.locator('#sheet details.foldout').filter({ hasText: 'Fix what the list got wrong' });
    is('the practice sheet has a correction section', 1, await fold.count());
    yes('shut to begin with, so reading the sheet is unchanged',
      !(await fold.first().evaluate((e) => e.open)));
    await fold.locator('summary').click();
    for (const id of ['dName', 'dAddr', 'dCity', 'dState', 'dZip', 'dPhone']) {
      yes(`there is a box for ${id.slice(1).toLowerCase()}`,
        await page.locator('#' + id).isVisible());
    }
    yes('and it says the correction will stick',
      /will not put the old value back/i.test(await fold.first().innerText()));
  }

  // ------------------------------------------------ saving a correction ---
  console.log('\n=== typing a new name and saving it ===');
  const newName = `Deerfield Allergy ${Date.now() % 100000}`;
  {
    // The block above left the section open; open it only if it is not.
    const fold = page.locator('#sheet details.foldout').filter({ hasText: 'Fix what the list got wrong' }).first();
    if (!(await fold.evaluate((e) => e.open))) await fold.locator('summary').click();
    await page.fill('#dName', newName);
    await page.click('#dSave');
    await page.waitForTimeout(1200);
    const row = await db.one('SELECT name, edited_fields FROM sites WHERE id = $1', [SITE]);
    is('the practice is renamed', newName, row.name);
    yes('and the row records who owns the name now',
      row.edited_fields.includes('name'), row.edited_fields.join(','));

    await openPractice(page, SITE);
    is('reopening shows the new name', newName,
      (await page.locator('#sheet h3').innerText()).trim());
  }

  // --------------------------------- the trap the folded section sets -----
  console.log('\n=== saving a tier does not claim the address ===');
  {
    const was = await db.one('SELECT edited_fields, tier FROM sites WHERE id = $1', [SITE]);
    await openPractice(page, SITE);
    // Deliberately without opening the correction section: the boxes are
    // posted anyway, and that must not count as typing in them.
    await page.selectOption('#dTier', was.tier === 'A' ? 'B' : 'A');
    await page.click('#dSave');
    await page.waitForTimeout(1200);
    const now = await db.one('SELECT edited_fields, tier FROM sites WHERE id = $1', [SITE]);
    yes('the tier changed', now.tier !== was.tier, `${was.tier} -> ${now.tier}`);
    is('and nothing new was claimed as hand-corrected',
      was.edited_fields.slice().sort().join(','), now.edited_fields.slice().sort().join(','));
  }

  // ------------------------------------------------------ a prescriber ----
  console.log('\n=== correcting a prescriber in the roster ===');
  {
    await openPractice(page, SITE);
    const first = page.locator('[data-pedit]').first();
    const pid = await first.getAttribute('data-pedit');
    await first.scrollIntoViewIfNeeded();
    await first.click();
    const form = page.locator(`[data-pform="${pid}"]`);
    yes('Correct opens a form on that row', await form.isVisible());

    const name = `Okonkwo, Ada ${Date.now() % 1000}`;
    await form.locator('[data-pf="name"]').fill(name);
    await form.locator(`[data-psave="${pid}"]`).click();
    await page.waitForTimeout(1500);
    is('the prescriber is renamed', name,
      (await db.one('SELECT name FROM providers WHERE id = $1', [pid])).name);
    yes('and the sheet is showing it', (await page.locator('#sheet').innerText()).includes(name));
  }

  console.log('\n=== taking one off, and putting them back ===');
  {
    const off = page.locator('[data-poff]').first();
    const pid = await off.getAttribute('data-poff');
    await off.scrollIntoViewIfNeeded();
    await off.click();
    await page.waitForTimeout(1500);
    const row = await db.one(
      'SELECT active, deactivated_by_hand FROM providers WHERE id = $1', [pid]);
    yes('they come off the practice', row.active === false && row.deactivated_by_hand);
    yes('the row stays on screen so it can be undone',
      await page.locator(`[data-pon="${pid}"]`).count() > 0);
    await page.locator(`[data-pon="${pid}"]`).click();
    await page.waitForTimeout(1500);
    yes('and Put back restores them',
      (await db.one('SELECT active FROM providers WHERE id = $1', [pid])).active === true);
  }

  console.log('\n=== adding one the list does not have ===');
  {
    await openPractice(page, SITE);
    await page.locator('[data-padd]').first().scrollIntoViewIfNeeded();
    await page.locator('[data-padd]').first().click();
    await page.waitForSelector('#apName', { timeout: 8000 });
    const name = `Barros, Luis ${Date.now() % 1000}`;
    await page.fill('#apName', name);
    await page.fill('#apSpec', 'Allergy & Immunology');
    await page.click('#apSave');
    await page.waitForTimeout(1500);
    const row = await db.one(
      'SELECT npi, added_by_hand FROM providers WHERE site_id = $1 AND name = $2', [SITE, name]);
    yes('the prescriber is added to the practice', !!row, name);
    yes('with a local key, not an invented NPI',
      !!row && String(row.npi).startsWith('local:'), row && row.npi);
  }

  // ------------------------------------------------------- the edit log --
  console.log('\n=== the sheet can show what has been corrected ===');
  {
    await openPractice(page, SITE);
    const log = page.locator('#editLog');
    is('there is a history section', 1, await log.count());
    await log.locator('summary').click();
    await page.waitForFunction(
      () => !/Loading/.test(document.getElementById('editList').innerText),
      null, { timeout: 8000 });
    const text = await page.locator('#editList').innerText();
    yes('it lists the rename', text.includes(newName), text.slice(0, 80));
    yes('with who made it', /Dana Manager/.test(text));
  }

  // ------------------------------------------------------- who sees it ---
  console.log('\n=== a rep gets the contact edits and nothing else ===');
  {
    const rep = await ctx.newPage();
    await signIn(rep, 'rep@example.test');
    await rep.goto(`${BASE}/sites?open=${SITE}`, { waitUntil: 'networkidle' });
    await rep.waitForSelector('#sheet h3', { timeout: 15000 });
    is('no correction section for a rep', 0,
      await rep.locator('summary:has-text("Fix what the list got wrong")').count());
    is('and no prescriber actions', 0, await rep.locator('[data-pedit]').count());
    await rep.close();
  }

  yes('no console errors anywhere in that', errors.length === 0, errors.join(' | '));


  // Put the list back. Anything left deactivated by hand, or added by it,
  // turns up as a missing or extra prescriber in a suite three files away,
  // which is a baffling failure a long way from its cause.
  //
  // Which practices are affected has to be read *first*: both statements below
  // change who is on a practice, and after them there is nothing left to ask.
  // And both change the practice's summary counts, so the rollup has to run —
  // without it `sites.n_providers` is left one too high, and the next run of
  // this suite reads a prescriber count that does not match the prescribers.
  // That is exactly how this was found.
  const touched = await db.many(
    `SELECT DISTINCT site_id FROM providers
      WHERE npi ~ '^local:' OR deactivated_by_hand`);
  await db.query(
    `UPDATE providers SET active = TRUE, deactivated_by_hand = FALSE
      WHERE deactivated_by_hand AND npi !~ '^local:'`);
  await db.query(`DELETE FROM providers WHERE npi ~ '^local:'`);
  if (touched.length) {
    await require('../src/rollup').rollup(touched.map((r) => r.site_id));
  }
  console.log(`\npassed ${PASS}   failed ${FAIL}`);
  await browser.close();
  await db.pool.end();
  process.exit(FAIL ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  try { await db.pool.end(); } catch { /* already closed */ }
  process.exit(1);
});
