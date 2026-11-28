// Writing the cheat sheets, and who may.
//
// Eight sheets, one per therapy line, written by a manager on the Data
// screen and read by a rep at a practice. The thing worth testing is the
// gate between those two: a sheet is live only when the four answers an
// office actually asks are filled in, and "filled in" excludes the
// [PLACEHOLDER] text these templates are written with. The talk track
// before it shipped "[REFERRAL FAX]" to a rep's phone, and a rep read it
// out to a referral coordinator.
//
//   node test/cheat-sheets.js
//   SHOTS=/tmp/shots node test/cheat-sheets.js

const { chromium } = require('playwright');
const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const SHOTS = process.env.SHOTS || '';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();
const psql1 = (sql) => psql(sql).split('\n')[0].trim();

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(54)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(54)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

async function session(email) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  if (!r.ok) throw new Error(`login ${email}: ${r.status}`);
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return async (method, url, body) => {
    const res = await fetch(BASE + url, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch (e) { json = null; }
    return { status: res.status, body: json };
  };
}

const full = {
  lines_fit: 'IV antibiotics — OPAT, osteomyelitis, endocarditis',
  how_to_refer: 'fax 513-555-0144 or call 513-555-0100',
  what_we_need: 'referral form, chart notes, insurance card',
  benefits_check: '1-2 business days',
  signed_order: 'not required',
  form_url: 'https://example.test/abx.pdf',
};

(async () => {
  const mgrEmail = psql1("select email from users where role='manager' and active order by id limit 1");
  const repEmail = psql1("select email from users where role='rep' and active order by id limit 1");
  const ownerEmail = psql1("select email from users where role='owner' and active order by id limit 1");

  // Back to empty, so "not written yet" is the starting state for the line
  // this file works on and nothing an earlier run left behind decides it.
  psql(`update cheat_sheets set lines_fit = null, how_to_refer = null,
          what_we_need = null, benefits_check = null, signed_order = null,
          form_url = null, notes = null where therapy = 'abx'`);

  const mgr = await session(mgrEmail);
  const rep = await session(repEmail);

  // ---- the eight lines ---------------------------------------------------
  {
    const r = await mgr('GET', '/api/cheat-sheets');
    eqq('there are eight sheets', (r.body.sheets || []).length, 8);
    const codes = r.body.sheets.map((s) => s.therapy);
    yes('pulmonology is its own line, not folded into the biologic',
      codes.includes('pulm') && codes.includes('asthma'), codes.join(','));
    eqq('IG comes first, being most of the business', codes[0], 'ig');
    const abx = r.body.sheets.find((s) => s.therapy === 'abx');
    yes('an empty sheet is not live', abx.ready === false);
    eqq('and says what it needs', abx.blanks.length, 4);
  }

  // ---- what makes a sheet live -------------------------------------------
  {
    const part = await mgr('PUT', '/api/cheat-sheets/abx', {
      lines_fit: full.lines_fit, how_to_refer: full.how_to_refer,
    });
    eqq('a part-written sheet saves', part.status, 200);
    yes('and is still not live', part.body.sheet.ready === false);
    yes('naming the three still missing',
      part.body.sheet.blanks.length === 3, part.body.sheet.blanks.join(', '));

    // The failure this gate exists for.
    const holed = await mgr('PUT', '/api/cheat-sheets/abx', {
      what_we_need: '[WHAT WE NEED]', benefits_check: full.benefits_check,
      form_url: full.form_url,
    });
    yes('a sheet with a placeholder left in it is not live',
      holed.body.sheet.ready === false, holed.body.sheet.blanks.join(', '));
    yes('and the placeholder is named as the hole',
      /what we need/i.test(holed.body.sheet.blanks.join(' ')));

    const done = await mgr('PUT', '/api/cheat-sheets/abx', {
      what_we_need: full.what_we_need, signed_order: full.signed_order,
    });
    yes('filling the last hole makes it live', done.body.sheet.ready === true);
    eqq('and the earlier fields were not blanked by the later saves',
      done.body.sheet.how_to_refer, full.how_to_refer);
  }

  // ---- who may write one -------------------------------------------------
  {
    const r = await rep('PUT', '/api/cheat-sheets/abx', { notes: 'rep was here' });
    eqq('a rep cannot write a cheat sheet', r.status, 403);
    eqq('and nothing changed',
      psql1("select coalesce(notes,'-') from cheat_sheets where therapy='abx'"), '-');

    const read = await rep('GET', '/api/cheat-sheets');
    eqq('but can read them', read.status, 200);
  }
  if (ownerEmail) {
    const owner = await session(ownerEmail);
    const r = await owner('PUT', '/api/cheat-sheets/abx', { notes: 'owner was here' });
    eqq('nor can the owner, who is read-only', r.status, 403);
  }

  // ---- nothing about a patient -------------------------------------------
  {
    const r = await mgr('PUT', '/api/cheat-sheets/abx', {
      notes: 'Margaret Chen, DOB 03/14/1948, started IVIG Tuesday',
    });
    eqq('a patient detail is refused', r.status, 400);
    yes('and says why', !!(r.body || {}).no_patient_details);
  }

  // ---- a line that does not exist ----------------------------------------
  {
    const r = await mgr('PUT', '/api/cheat-sheets/kombucha', { notes: 'x' });
    eqq('an invented therapy line is refused', r.status, 400);
  }

  // ---- the editor ---------------------------------------------------------
  {
    const browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 1180, height: 1000 } });
    const page = await ctx.newPage();
    page.__errors = [];
    page.on('pageerror', (e) => page.__errors.push(String(e)));
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    await page.fill('#email', mgrEmail);
    await page.fill('#pw', PW);
    await page.click('#go');
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
    await page.goto(`${BASE}/manage`, { waitUntil: 'networkidle' });
    await page.click('nav.tabs button[data-view="data"]');
    await page.waitForTimeout(1500);
    await page.click('#dataNav [data-data="cheats"]');
    await page.waitForSelector('.csedit', { timeout: 10000 });

    eqq('eight cards on the Data screen', await page.locator('.csedit').count(), 8);
    const abxCard = page.locator('[data-cs="abx"]');
    yes('a finished sheet is marked live',
      /Live/.test(await abxCard.locator('.chip').textContent()));
    const igCard = page.locator('[data-cs="ig"]');
    const igChip = await igCard.locator('.chip').textContent();
    yes('an unfinished one says what it is missing', /Missing/.test(igChip), igChip);

    // Edit in place and watch the card change its own mind.
    await igCard.locator('[data-csf="how_to_refer"]').fill(full.how_to_refer);
    await igCard.locator('[data-csf="what_we_need"]').fill(full.what_we_need);
    await igCard.locator('[data-csf="benefits_check"]').fill(full.benefits_check);
    await igCard.locator('[data-csf="form_url"]').fill('https://example.test/ig.pdf');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/mgr-cheat-sheets.png`, fullPage: true });
    await igCard.locator('[data-cssave]').click();
    await page.waitForTimeout(1500);

    const after = await igCard.locator('.chip').textContent();
    yes('saving the last answer turns the card live', /Live/.test(after), after);
    yes('and says so in words', /reps see this now/i
      .test(await igCard.locator('.csnote').textContent()));
    eqq('the database agrees',
      psql1("select coalesce(benefits_check,'-') from cheat_sheets where therapy='ig'"),
      full.benefits_check);

    yes('no console errors', page.__errors.length === 0, page.__errors.slice(0, 2).join(' | '));
    await browser.close();
  }

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
