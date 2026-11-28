// The debrief, on the phone it is filled in on.
//
// 390px, standing in a car park, in a hurry. Everything with a fixed set of
// answers is a tap target rather than a dropdown, the two required answers
// say so before Save is pressed rather than after, and the button says what
// the visit is about to earn.
//
// The API side is test/debrief-v2.js. This is the screen: that the right
// questions appear, that the one which only sometimes applies only
// sometimes appears, and that what the rep taps is what gets sent.
//
//   node test/debrief-screen.js            run it
//   SHOTS=/tmp/shots node test/debrief-screen.js   and leave pictures behind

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

(async () => {
  const rep = psql1("select id from users where role = 'rep' and active order by id limit 1");
  const repEmail = psql1("select email from users where role = 'rep' and active order by id limit 1");
  const today = psql1("select (now() at time zone 'America/New_York')::date::text");
  const zone = psql1('select id from zones order by id limit 1');

  // A practice a caller has already qualified, so the question that only
  // applies then is on screen, and an A-tier one so the points line has
  // something in it.
  const site = psql1(`select id from sites where active and lat is not null
                       order by id limit 1`);
  psql(`update sites set tier = 'A', referral_contact = 'Dana',
          intel_verified_at = now() - interval '10 days' where id = ${site}`);

  psql(`delete from visits where user_id = ${rep};
        delete from plan_stops where plan_id in (select id from day_plans where user_id = ${rep});
        delete from day_plans where user_id = ${rep};`);
  const plan = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                      values (${rep}, '${today}', ${zone}, 1) returning id`);
  psql(`insert into plan_stops (plan_id, site_id, seq, status)
        values (${plan}, ${site}, 1, 'pending')`);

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
  await page.fill('#email', repEmail);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });

  // Start the visit through the API — the walk-up flow has its own test, and
  // this file is about what happens after the rep sits back in the car.
  const enc = await page.evaluate(async (s) => {
    const r = await fetch('/api/encounters', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: Number(s) }),
    });
    const b = await r.json();
    return b.encounter ? b.encounter.id : null;
  }, site);
  yes('a visit is running', !!enc, String(enc));

  // Ten minutes on site is what makes it count, so the clock is wound back
  // rather than waited out.
  psql(`update visits set started_at = now() - interval '27 minutes',
          meters_from_site = 40 where id = ${enc}`);

  await page.goto(`${BASE}/route`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);
  const endBtn = page.locator('#btnEnd, button:has-text("End visit")').first();
  if (await endBtn.count()) {
    await endBtn.click();
  } else {
    await page.evaluate(() => { if (typeof openDebrief === 'function') openDebrief(); });
  }
  await page.waitForSelector('#dDone', { timeout: 15000 });
  await page.waitForTimeout(800);

  // ---- the questions ------------------------------------------------------
  const sheet = (await page.locator('#sheet').textContent()).replace(/\s+/g, ' ');
  yes('it says the visit is verified and how long', /verified · 27 minutes/.test(sheet),
    sheet.slice(0, 60));
  yes('it asks who you got in front of', /Who did you get in front of\?/.test(sheet));
  yes('it asks how it went', /How did it go\?/.test(sheet));
  yes('and whether the caller was right, for a practice they qualified',
    /Was the caller's info right\?/.test(sheet));
  yes('it asks what you could not answer', /Questions you couldn't answer/.test(sheet));
  yes('and what happens next', /Next step/.test(sheet));
  // Added with practice progression. visit_type is the only field in the app
  // that can say a booked meeting actually happened rather than merely being
  // in a diary, which is what makes the "engaged" stage knowable.
  yes('it asks what kind of visit it was', /What kind of visit\?/.test(sheet));
  yes('and what was booked for next time', /What did you book\?/.test(sheet));
  eqq('three kinds of visit, as tap targets',
    await page.locator('[data-choice="visit_type"] .out').count(), 3);
  eqq('four answers for who you met, as tap targets',
    await page.locator('[data-choice="met_who"] .out').count(), 4);
  yes('the old three-way questions are gone',
    !/Where does this practice stand|What went well|unprepared/i.test(sheet));

  if (SHOTS) await page.screenshot({ path: `${SHOTS}/rep-debrief-empty.png` });

  // ---- it will not save half-answered -------------------------------------
  await page.click('#dDone');
  await page.waitForTimeout(600);
  yes('Save with nothing picked is refused',
    /Who did you get in front of/.test(await page.locator('#dErr').textContent()));
  eqq('and nothing was written',
    psql1(`select status from visits where id = ${enc}`), 'in_progress');

  // ---- the points line ----------------------------------------------------
  await page.click('[data-choice="met_who"] .out:has-text("Contact on our list")');
  await page.waitForTimeout(400);
  const btn = (await page.locator('#dDone').textContent()).trim();
  yes('the button says what it will earn', /\+\d+ pts/.test(btn), btn);
  // The words are the rules' own labels, sent down with the figures, so the
  // screen never names a rule or a number of its own.
  const breakdown = (await page.locator('#dPts').textContent()).replace(/\s+/g, ' ');
  yes('and shows the working', /Verified visit \+5/.test(breakdown), breakdown);
  yes('including meeting the decision-maker', /Decision-maker met \+10/.test(breakdown));

  // ---- the conditional follow-up -----------------------------------------
  yes('"what was different" is hidden until it is needed',
    await page.locator('#dDiffWrap').isHidden());
  await page.click('[data-choice="caller_info"] .out:has-text("Partly")');
  await page.waitForTimeout(400);
  yes('and appears when the answer is partly',
    await page.locator('#dDiffWrap').isVisible());

  // ---- what kind of visit is required too ---------------------------------
  await page.click('[data-choice="went"] .out:has-text("Good")');
  await page.click('#dDone');
  await page.waitForTimeout(600);
  yes('Save without the kind of visit is refused',
    /What kind of visit/.test(await page.locator('#dErr').textContent()));
  eqq('and still nothing was written',
    psql1(`select status from visits where id = ${enc}`), 'in_progress');
  await page.click('[data-choice="visit_type"] .out:has-text("Drop-in")');
  await page.waitForTimeout(500);
  // The form says what the answers will do to the practice before Save, from
  // the same module the server uses. See src/stages.js.
  const stageLine = (await page.locator('#dStage').textContent()).trim();
  yes('and the form says what it will do to the practice',
    /Moves to|Stays at/.test(stageLine), stageLine.slice(0, 52));

  // And when it will not move it, it says so and insists on a reason. Which
  // of the two happens depends on where this practice already is, so the
  // test follows the form rather than assuming — the point being that the
  // two always agree with each other.
  const mustSay = await page.locator('#dNoMoveWrap').isVisible();
  if (mustSay) {
    yes('a visit that moves nothing says so', /Stays at/.test(stageLine));
    await page.click('#dDone');
    await page.waitForTimeout(600);
    yes('and Save is refused until the rep says why',
      /Why didn.t it move/i.test(await page.locator('#dErr').textContent()));
    await page.click('[data-choice="no_move_reason"] .out:has-text("Next step booked")');
    await page.waitForTimeout(300);
  } else {
    // Not asked, for one of three reasons: the visit moves it, or it is
    // already past the point a visit can move it, or somebody has parked
    // it. All three are states where "why didn't it move?" has no answer
    // the rep could give.
    yes('no reason is asked when there is nothing for the rep to explain',
      /Moves to|Only a referral|On hold/.test(stageLine), stageLine.slice(0, 52));
  }

  // ---- save ---------------------------------------------------------------
  await page.fill('#dMetName', 'Dr Patel');
  await page.fill('#dDiff', 'Dr Patel moved to Wednesdays');
  await page.fill('#dUnanswered', 'benefits verification turnaround for IG');
  await page.selectOption('#dNextStep', 'revisit');
  await page.waitForTimeout(300);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/rep-debrief-filled.png` });

  await page.click('#dDone');
  await page.waitForTimeout(2500);

  const saved = psql1(`select met_who || '|' || went || '|' || coalesce(caller_info,'-')
                         || '|' || coalesce(next_step,'-') || '|' || coalesce(met_name,'-')
                         from visits where id = ${enc}`);
  eqq('what was tapped is what was saved', saved,
    'prescriber|good|partly|revisit|Dr Patel');
  eqq('including what kind of visit it was',
    psql1(`select visit_type from visits where id = ${enc}`), 'drop_in');
  if (mustSay) {
    eqq('and why it did not move the practice',
      psql1(`select no_move_reason from visits where id = ${enc}`), 'next_step_booked');
  }
  eqq('and what was different with it',
    psql1(`select caller_info_note from visits where id = ${enc}`),
    'Dr Patel moved to Wednesdays');
  eqq('the visit is finished', psql1(`select status from visits where id = ${enc}`), 'complete');

  if (SHOTS) {
    await page.waitForTimeout(1200);
    await page.screenshot({ path: `${SHOTS}/rep-route-after.png` });
  }

  yes('no console errors', page.__errors.length === 0, page.__errors.slice(0, 2).join(' | '));

  await browser.close();

  // The visit goes back. A practice visited this morning scores lower
  // than one nobody has been to, which quietly changes who is on the
  // next route another suite builds.
  psql(`delete from visits where user_id = ${rep};
        delete from plan_stops where plan_id = ${plan};
        delete from day_plans where id = ${plan};`);
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
