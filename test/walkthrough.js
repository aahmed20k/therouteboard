// Walk the whole app as every role and report what looks wrong.
//
// Not a pass/fail suite — the suites next door already assert behaviour. This
// is the other thing: open every screen the way a person does, and look at
// what is actually on it.
//
// It catches the class of problem that tests are bad at and a person spots in
// two seconds: a figure rendering as "undefined", a date as "Invalid Date", an
// object printed as "[object Object]", a label that still says "0 of 0", a
// screen that is silently empty. Every one of those renders perfectly as far
// as a DOM assertion is concerned.
//
//   node test/walkthrough.js            # report
//   SHOTS=1 node test/walkthrough.js    # also write screenshots
//
// Needs a running server. Screenshots land in /tmp/walkthrough/.

const fs = require('fs');
const { chromium } = require('playwright');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const SHOTS = process.env.SHOTS === '1';
const DIR = process.env.SHOT_DIR || '/tmp/walkthrough';

// Text that should never reach a screen. Each is a specific failure wearing
// ordinary clothes: a missing field, a date that did not parse, an object
// interpolated into a string, a count of a thing that does not apply.
const SMELLS = [
  [/\bundefined\b/, 'the word "undefined"'],
  [/\bNaN\b/, 'NaN'],
  [/\[object Object\]/, 'an object printed as [object Object]'],
  [/Invalid Date/, 'Invalid Date'],
  [/\bnull\b/, 'the word "null"'],
  [/\b0 of 0\b/, '"0 of 0"'],
  [/\bNone None\b|\bundefined undefined\b/, 'a doubled empty value'],
  [/\$NaN|\bNaN%/, 'a broken number'],
  [/1970-01-01|Jan 1, 1970/, 'the epoch, which means a missing date'],
];

// Role -> the pages they can open, and the in-page tabs worth clicking.
const ROLES = [
  ['manager', 'manager@example.test',
    [['/dashboard'],
      ['/assign', 'nav.tabs button[data-view]'],
      ['/map', 'nav.tabs button[data-view]'],
      ['/review', 'nav.tabs button[data-view]'],
      ['/manage', 'nav.tabs button[data-view]'], ['/calls'],
     ['/intake'], ['/sites'], ['/route']]],
  ['rep', 'rep@example.test', [['/route'], ['/sites']]],
  ['caller', 'caller@example.test', [['/calls', '.subnav .link[data-view]'], ['/sites']]],
  ['owner', 'owner@example.test', [['/dashboard'], ['/calls'], ['/sites']]],
  ['intake', 'intake@example.test', [['/intake'], ['/sites']]],
];

const findings = [];
const note = (role, where, what, detail) =>
  findings.push({ role, where, what, detail: String(detail || '').slice(0, 160) });

async function signIn(page, email) {
  await page.goto(`${BASE}/login`);
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await Promise.all([
    page.waitForURL((u) => !/\/login/.test(u.toString()), { timeout: 15000 }),
    page.click('#go'),
  ]).catch(() => {});
}

// Only the text a person can actually read: hidden panels hold the other
// tabs' markup and would report every smell five times over.
async function visibleText(page) {
  return page.evaluate(() => {
    const seen = [];
    const walk = (el) => {
      for (const c of el.children) {
        const s = getComputedStyle(c);
        if (s.display === 'none' || s.visibility === 'hidden' || c.hidden) continue;
        if (c.children.length === 0) {
          const t = (c.textContent || '').trim();
          if (t) seen.push(t);
        } else walk(c);
      }
    };
    walk(document.body);
    return seen.join(' · ');
  });
}

async function look(page, role, where) {
  await page.waitForTimeout(700);
  const text = await visibleText(page);
  for (const [re, label] of SMELLS) {
    const m = text.match(re);
    if (!m) continue;
    const i = Math.max(0, m.index - 60);
    note(role, where, label, '…' + text.slice(i, m.index + 70) + '…');
  }
  // A screen with almost nothing on it is either genuinely empty or broken,
  // and the difference is whether it says so.
  if (text.length < 120 && !/no |nothing|none|empty|yet\b/i.test(text)) {
    note(role, where, 'the screen is nearly blank and does not say why', text.slice(0, 90));
  }
  if (SHOTS) {
    const name = `${role}${where.replace(/[^a-z0-9]+/gi, '-')}.png`;
    await page.screenshot({ path: `${DIR}/${name}` }).catch(() => {});
  }
}

(async () => {
  if (SHOTS) fs.mkdirSync(DIR, { recursive: true });
  const browser = await chromium.launch();

  for (const [role, email, pages] of ROLES) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    page.on('pageerror', (e) => note(role, 'script', 'a script threw', e.message));
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const t = m.text();
      // Blocked map tiles are this sandbox, not the app.
      if (/ERR_TUNNEL|tile|openstreetmap/i.test(t)) return;
      note(role, 'console', 'a console error', t);
    });
    page.on('response', (r) => {
      if (r.status() >= 500) note(role, r.url().replace(BASE, ''), `HTTP ${r.status()}`, '');
    });

    await signIn(page, email);
    if (/\/login/.test(page.url())) { note(role, '/login', 'could not sign in', email); await page.close(); continue; }

    for (const [path, tabSel] of pages) {
      const res = await page.goto(BASE + path, { waitUntil: 'networkidle' }).catch(() => null);
      if (!res) { note(role, path, 'the page did not load', ''); continue; }
      if (res.status() === 403 || res.status() === 404) continue;   // not theirs; fine
      await look(page, role, path);

      if (!tabSel) continue;
      const tabs = await page.$$eval(tabSel, (els) =>
        els.map((e) => e.dataset.view).filter(Boolean)).catch(() => []);
      for (const v of tabs) {
        await page.click(`${tabSel}[data-view="${v}"]`).catch(() => {});
        await look(page, role, `${path}#${v}`);
      }
    }
    await page.close();
  }
  await browser.close();

  console.log(`walked ${ROLES.length} roles\n`);
  if (!findings.length) { console.log('nothing looked wrong.'); return; }

  // Group, because one broken helper shows up on nine screens and reading it
  // nine times tells you nothing the first time did not.
  const byWhat = new Map();
  for (const f of findings) {
    const k = f.what;
    if (!byWhat.has(k)) byWhat.set(k, []);
    byWhat.get(k).push(f);
  }
  for (const [what, list] of [...byWhat].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`${list.length}x  ${what}`);
    for (const f of list.slice(0, 6)) {
      console.log(`      ${f.role.padEnd(8)} ${f.where.padEnd(22)} ${f.detail}`);
    }
    if (list.length > 6) console.log(`      …and ${list.length - 6} more`);
    console.log();
  }
  if (SHOTS) console.log(`screenshots in ${DIR}`);
})().catch((e) => { console.error('the walkthrough itself fell over:', e.message); process.exit(1); });
