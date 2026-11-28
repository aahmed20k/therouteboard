// What came before a referral, shown while it is still being typed.
//
// Intake is the one place where somebody can still say "that is not right,
// the visit was the week before" with the paper in front of them. After
// saving it is a column on a list that nobody corrects.
//
// Two blocks, deliberately not one. Core says what happened and in what
// order — "Sam visited 9 days before" — and stops there, because a referral
// nine days after a visit probably followed it and "followed" is as much as
// the data supports. That is the whole subject of the note at the top of
// src/attribution.js. The scoring add-on says who it credits, which is a
// different claim resting on a different basis, and lives in its own block
// so that switching the feature off leaves intake with the sequence and
// nothing claiming anybody won anything.
//
//   node test/intake-preceding.js

const { chromium } = require('playwright');
const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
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
  return async (method, url) => {
    const res = await fetch(BASE + url, { method, headers: { cookie } });
    let json = null;
    try { json = await res.json(); } catch (e) { json = null; }
    return { status: res.status, body: json };
  };
}

(async () => {
  const repId = psql1("select id from users where role='rep' and active order by id limit 1");
  const repName = psql1(`select name from users where id = ${repId}`);
  const today = psql1("select (now() at time zone 'America/New_York')::date::text");
  const intakeEmail = psql1(
    "select email from users where active and role in ('intake','manager') order by role desc limit 1");
  const sites = psql(`select id from sites where active and lat is not null
                       order by id limit 3`).split('\n').map(Number);

  psql(`delete from visits where site_id = any(array[${sites.join(',')}]);
        delete from calls where site_id = any(array[${sites.join(',')}]);`);

  // 0: a verified visit nine days ago — the ordinary case.
  psql(`insert into visits (site_id, user_id, status, outcome, checked_in_at,
                            duration_seconds, meters_from_site, debrief)
        values (${sites[0]}, ${repId}, 'complete', 'coordinator',
                (date '${today}' - 9)::timestamptz + time '10:00',
                1500, 40, '{"how_it_went":"Well"}'::jsonb)`);

  // 1: a visit that did not verify — four minutes in the car park.
  psql(`insert into visits (site_id, user_id, status, outcome, checked_in_at,
                            duration_seconds, meters_from_site, debrief)
        values (${sites[1]}, ${repId}, 'complete', 'staff',
                (date '${today}' - 3)::timestamptz + time '10:00',
                240, 40, '{"how_it_went":"Mixed"}'::jsonb)`);

  // 2: nothing at all.

  const intake = await session(intakeEmail);

  // ---- core: the sequence ------------------------------------------------
  {
    const r = await intake('GET',
      `/api/referrals/preceding?site_id=${sites[0]}&date=${today}`);
    eqq('core answers what came before', r.status, 200);
    eqq('a visit', r.body.touch.kind, 'visit');
    eqq('by the person who made it', r.body.touch.who, repName);
    eqq('and how long before', r.body.touch.days_after, 9);
    eqq('with the window it looked back over', r.body.window_days, 60);
  }
  {
    const r = await intake('GET',
      `/api/referrals/preceding?site_id=${sites[2]}&date=${today}`);
    yes('and says plainly when there was nothing', r.body.touch === null);
  }
  {
    const r = await intake('GET', '/api/referrals/preceding?date=' + today);
    eqq('it needs a practice', r.status, 400);
  }

  // ---- the add-on: the credit --------------------------------------------
  {
    const r = await intake('GET',
      `/api/points/preview/referral?site_id=${sites[0]}&date=${today}`);
    eqq('the add-on answers who it credits', r.status, 200);
    eqq('the person whose visit it followed', (r.body.credits || {}).name, repName);
    yes('with what the rule is worth', (r.body.credits || {}).points > 0,
      String((r.body.credits || {}).points));
  }
  {
    // The case that matters: a visit that did not verify credits nobody,
    // and the preview says so rather than naming somebody who will not be
    // paid when the referral is saved.
    const r = await intake('GET',
      `/api/points/preview/referral?site_id=${sites[1]}&date=${today}`);
    yes('an unverified visit credits nobody', !r.body.credits, JSON.stringify(r.body));
    yes('and the reason is the visit, not a shrug',
      /not verified|ten minutes/.test(r.body.why || ''), r.body.why);
  }
  {
    const r = await intake('GET',
      `/api/points/preview/referral?site_id=${sites[2]}&date=${today}`);
    yes('nothing before it credits nobody either', !r.body.credits);
    yes('and says the window came up empty',
      /nothing happened/.test(r.body.why || ''), r.body.why);
  }

  // ---- and the two blocks on the screen ----------------------------------
  {
    const prov = psql1(
      `select id from providers where site_id = ${sites[0]} and active order by id limit 1`);
    if (!prov) {
      ok('no prescriber on the test practice to search for', 'screen check skipped');
    } else {
      const provName = psql1(`select name from providers where id = ${prov}`);
      const browser = await chromium.launch();
      const ctx = await browser.newContext({ viewport: { width: 420, height: 980 } });
      const page = await ctx.newPage();
      page.__errors = [];
      page.on('pageerror', (e) => page.__errors.push(String(e)));
      await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
      await page.fill('#email', intakeEmail);
      await page.fill('#pw', PW);
      await page.click('#go');
      await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
      await page.goto(`${BASE}/intake`, { waitUntil: 'networkidle' });
      await page.click('#btnNew');
      await page.waitForSelector('#rSearch', { timeout: 10000 });
      await page.fill('#rSearch', provName.slice(0, 12));
      await page.waitForSelector('[data-pick]', { timeout: 10000 });
      await page.locator('[data-pick]').first().click();
      await page.waitForSelector('#rBefore:not([hidden])', { timeout: 10000 });
      await page.waitForTimeout(900);

      const before = (await page.locator('#rBefore').textContent()).replace(/\s+/g, ' ');
      yes('the form says what came before', /What came before it/.test(before),
        before.slice(0, 80));
      yes('naming who and when', new RegExp(repName).test(before) && /days before/.test(before),
        before.slice(0, 120));
      yes('and that it is a sequence, not a conclusion',
        /not a conclusion/.test(before));

      const credit = page.locator('#ptsCredit');
      if (await credit.count()) {
        const c = (await credit.textContent()).replace(/\s+/g, ' ');
        yes('the credit is its own block, not merged into that one',
          /Who it credits/.test(c), c.slice(0, 80));
        yes('and core\'s block never uses the word', !/credits/i.test(before),
          before.slice(0, 80));
      } else {
        ok('scoring is switched off, so no credit block', 'as designed');
        ok('', '');
      }

      yes('no console errors', page.__errors.length === 0,
        page.__errors.slice(0, 2).join(' | '));
      await browser.close();
    }
  }

  // The visits this file invented go back: they are what it is about,
  // and a practice with a recent visit falls out of routes elsewhere.
  psql(`delete from visits where site_id = any(array[${sites.join(',')}]);`);

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
