// Standing in the waiting room.
//
// What the rep sees between walking in and walking out. The talk track this
// replaced was one checklist for every practice — mostly IG, twenty items,
// a "4 of 20 covered" count — so a pulmonary office got the IG script and
// the rep's job became getting through a form. A cheat sheet is the other
// shape: the five things an office asks, for the lines this practice
// actually prescribes, with nothing to tick.
//
// The rules worth holding onto:
//
//   A sheet nobody has finished is never read out. The old track shipped
//   with "[REFERRAL FAX]" in it and a rep read that to a coordinator. An
//   unfinished sheet says "Not written yet" and names what is missing.
//
//   A practice is shown its own lines. A neurology office gets neurology.
//
//   "Couldn't get in" ends the visit without a debrief, because asking who
//   you got in front of at a locked door is asking a question the button
//   already answered.
//
//   node test/at-the-practice.js
//   SHOTS=/tmp/shots node test/at-the-practice.js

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
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(54)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(54)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

(async () => {
  const rep = psql1("select id from users where role='rep' and active order by id limit 1");
  const email = psql1("select email from users where role='rep' and active order by id limit 1");
  const today = psql1("select (now() at time zone 'America/New_York')::date::text");
  const zone = psql1('select id from zones order by id limit 1');
  const sites = psql(`select id from sites where active and lat is not null
                       order by id limit 2`).split('\n').map(Number);

  // One sheet written through, one left half-done. Both lines are on the
  // practice, so the screen has to tell them apart rather than hide the
  // second or print its holes.
  psql(`update cheat_sheets set lines_fit = 'IG (CIDP, MMN, myasthenia), neurology infusions',
          how_to_refer = 'fax 513-555-0144 or call 513-555-0100',
          what_we_need = 'referral form, chart notes, insurance card',
          benefits_check = '1-2 business days',
          signed_order = 'yes — the prescriber can sign the one on the form',
          form_url = 'https://example.test/referral.pdf'
        where therapy = 'neuro'`);
  psql(`update cheat_sheets set lines_fit = 'IG for primary immunodeficiency',
          how_to_refer = '[REFERRAL FAX]', what_we_need = null,
          benefits_check = null, signed_order = null, form_url = null
        where therapy = 'ig'`);

  // A practice that prescribes both, with neurology leading.
  psql(`update sites set therapy_mix =
          '{"neuro":{"providers":6,"claims":220},"ig":{"providers":2,"claims":30}}'::jsonb,
          referral_contact = 'Dana'
        where id = ${sites[0]}`);
  psql(`delete from site_contacts where site_id = ${sites[0]}`);
  psql(`insert into site_contacts (site_id, name, role, routes_referrals)
        values (${sites[0]}, 'Dana Reyes', 'referral coordinator', true)`);

  // A question an earlier visit could not answer, which is the line the
  // "who to see" card carries in.
  psql(`delete from visits where site_id = ${sites[0]}`);
  psql(`insert into visits (site_id, user_id, status, outcome, checked_in_at,
                            duration_seconds, meters_from_site, unanswered, debrief)
        values (${sites[0]}, ${rep}, 'complete', 'coordinator', now() - interval '30 days',
                1400, 40, ${q('how long an IG prior auth takes')},
                '{"how_it_went":"Well"}'::jsonb)`);

  psql(`delete from visits where user_id = ${rep} and status = 'in_progress';
        delete from plan_stops where plan_id in (select id from day_plans where user_id = ${rep});
        delete from day_plans where user_id = ${rep};`);
  const plan = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                      values (${rep}, '${today}', ${zone}, 1) returning id`);
  const stop1 = psql1(`insert into plan_stops (plan_id, site_id, seq, status, anchor_at)
                       values (${plan}, ${sites[0]}, 1, 'pending', '10:30') returning id`);
  psql(`insert into plan_stops (plan_id, site_id, seq, status)
        values (${plan}, ${sites[1]}, 2, 'pending')`);

  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    permissions: ['geolocation'],
    geolocation: { latitude: 39.32, longitude: -84.41 },
  });
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });

  const enc = await page.evaluate(async ([s, st]) => {
    const r = await fetch('/api/encounters', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: Number(s), stop_id: Number(st) }),
    });
    const b = await r.json();
    return b.encounter ? b.encounter.id : null;
  }, [sites[0], stop1]);
  yes('a visit is running', !!enc, String(enc));
  psql(`update visits set meters_from_site = 40 where id = ${enc}`);

  await page.goto(`${BASE}/route`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.encounter', { timeout: 15000 });
  await page.waitForTimeout(1200);
  const text = (await page.locator('.encounter').textContent()).replace(/\s+/g, ' ');

  // ---- the header --------------------------------------------------------
  yes('it says which stop this is and the hour booked',
    /Stop 1 of 2 · booked 10:30/.test(text), text.slice(0, 60));
  yes('and that the location checked out', /Verified at the practice/.test(text));
  yes('the clock says when the visit starts counting',
    /Counts as a verified visit after 10 min/.test(text));

  // ---- who to see --------------------------------------------------------
  yes('who to ask for is on the screen', /Dana Reyes, referral coordinator/.test(text),
    text.slice(0, 90));
  yes('with what we could not answer last time',
    /Last time: how long an IG prior auth takes/.test(text));

  // ---- the cheat sheets --------------------------------------------------
  const cards = await page.locator('.cs').count();
  yes('a card for who to see and one per line prescribed here', cards === 3, String(cards));
  const first = (await page.locator('.cs').nth(1).textContent()).replace(/\s+/g, ' ');
  yes('the line they mostly prescribe comes first',
    /neurology infusion/i.test(first), first.slice(0, 50));
  yes('the sheet says how to refer', /fax 513-555-0144/.test(first));
  yes('and how long a benefits check takes', /1-2 business days/.test(first));
  eqq('and links the form to leave behind',
    await page.locator('.cs a[href="https://example.test/referral.pdf"]').count(), 1);

  const second = (await page.locator('.cs').nth(2).textContent()).replace(/\s+/g, ' ');
  yes('an unfinished sheet says so rather than showing its holes',
    /Not written yet/.test(second), second.slice(0, 70));
  yes('and names what is missing', /missing/.test(second));
  yes('the placeholder never reaches the rep', !/\[REFERRAL FAX\]/.test(text), text.slice(0, 50));

  // ---- the checklist is gone ---------------------------------------------
  eqq('no talk-track checklist', await page.locator('.tt-item').count(), 0);
  yes('and no "x of y covered" count', !/\d+\/\d+ covered/i.test(text));

  if (SHOTS) await page.screenshot({ path: `${SHOTS}/rep-at-practice.png`, fullPage: true });

  // ---- couldn't get in ---------------------------------------------------
  await page.click('#btnNoAccess');
  await page.waitForTimeout(2500);
  eqq('"couldn\'t get in" ends the visit',
    psql1(`select status from visits where id = ${enc}`), 'complete');
  eqq('as a visit that reached nobody',
    psql1(`select met_who || '|' || outcome from visits where id = ${enc}`), 'nobody|closed');
  eqq('with no debrief asked for', await page.locator('#dDone').count(), 0);
  // What a locked door is worth is a scoring question and lives with the
  // scoring: see the "couldn't get in" case alongside the other awards.

  yes('no console errors', page.__errors.length === 0, page.__errors.slice(0, 2).join(' | '));

  await browser.close();

  // Same reason as the other rep files: a practice with a recent visit
  // scores lower and falls out of routes other suites expect it on.
  psql(`delete from visits where site_id = any(array[${sites.join(',')}]);
        delete from plan_stops where plan_id = ${plan};
        delete from day_plans where id = ${plan};`);
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
