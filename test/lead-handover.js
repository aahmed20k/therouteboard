// Handing a lead to a person, and to intake.
//
// A caller marks Ohio GI in Springfield worth a visit. The only thing a
// manager could do with it was "Add to a route", and no route being built
// that week goes within an hour of Springfield — so it sat there, and the
// dashboard went on saying "still not on anybody's route" as though nobody
// had noticed.
//
// Two more answers. Give it to a person by name, with a date and a note, and
// it lands in their own follow-ups on whichever screen they work from. Or
// send it to intake, because a practice with a patient waiting is not a
// sales lead at all and a route is the wrong answer to it.
//
// The test that matters is the last one in each case: it has to arrive on
// somebody's screen. A hand-over that only writes a database row is a lead
// quietly dropped with extra steps.
//
//   node test/lead-handover.js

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

async function signIn(browser, email) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  return page;
}

(async () => {
  const mgr = psql("select email from users where role = 'manager' order by id limit 1");
  const caller = psql1("select id from users where role = 'caller' and active order by id limit 1");
  const callerEmail = psql1(
    "select email from users where role = 'caller' and active order by id limit 1"
  );
  const intakeEmail = psql1(
    "select email from users where role = 'intake' and active order by id limit 1"
  );

  psql('delete from lead_actions;');
  // Not already on somebody's route: a lead that is shows who is going
  // instead of offering what to do with it, which is correct and is not
  // what this file is about.
  const ids = psql(`select s.id from sites s
                     where s.active and not s.do_not_call
                       and s.visit_policy <> 'no_reps'
                       and not exists (
                         select 1 from plan_stops ps join day_plans p on p.id = ps.plan_id
                          where ps.site_id = s.id and ps.status = 'pending'
                            and p.plan_date >= current_date)
                     order by s.id desc limit 2`).split('\n');
  const [leadA, leadB] = ids.map(Number);
  for (const id of [leadA, leadB]) {
    psql(`update sites set lead = 'lead', lead_at = now() - interval '12 days',
            lead_by = ${caller}, lead_note = 'asked us to come in' where id = ${id}`);
  }
  const nameA = psql1(`select name from sites where id = ${leadA}`);

  const browser = await chromium.launch();
  const page = await signIn(browser, mgr);

  const openAssign = async () => {
    await page.goto(`${BASE}/assign`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#leadList', { timeout: 20000 });
    await page.waitForTimeout(1800);
  };

  // ---- the manager has more than one answer ------------------------------
  await openAssign();
  yes('a lead can be handed to a person',
    await page.locator(`#leadList [data-leadgive="${leadA}"]`).count() > 0);
  yes('and sent to intake',
    await page.locator(`#leadList [data-leadintake="${leadA}"]`).count() > 0);

  // ---- handing it to the caller ------------------------------------------
  await page.locator(`#leadList [data-leadgive="${leadA}"]`).click();
  await page.waitForSelector('#giveWho', { timeout: 10000 });

  await page.click('#giveGo');
  await page.waitForTimeout(700);
  eqq('handing it to nobody is refused',
    psql1(`select count(*) from lead_actions where site_id = ${leadA}`), '0');

  const when = psql1("select to_char(now() + interval '3 days', 'YYYY-MM-DD')");
  await page.selectOption('#giveWho', String(caller));
  await page.fill('#giveWhen', when);
  await page.fill('#giveWhy', 'ring and ask for the MA on duty');
  await page.click('#giveGo');
  await page.waitForTimeout(1800);

  eqq('it is recorded against the practice',
    psql1(`select action from lead_actions where site_id = ${leadA} and closed_at is null`),
    'assigned');
  eqq('with the person it went to',
    psql1(`select assigned_to from lead_actions where site_id = ${leadA} and closed_at is null`),
    String(caller));
  eqq('and the date', psql1(
    `select due_on::text from lead_actions where site_id = ${leadA} and closed_at is null`), when);
  eqq('and what they were asked to do', psql1(
    `select reason from lead_actions where site_id = ${leadA} and closed_at is null`),
  'ring and ask for the MA on duty');

  await openAssign();
  // The chip, not the row text: the caller's name already appears on every
  // lead as the person who marked it, so matching on the name alone passes
  // whether or not the hand-over is shown at all.
  const whoName = psql1(`select name from users where id = ${caller}`);
  const chip = page.locator(`#leadList .arow:has-text("${nameA.slice(0, 18)}") .chip.done`);
  const chipText = (await chip.allTextContents()).join(' ').replace(/\s+/g, ' ');
  yes('the lead list says who has it', /with /i.test(chipText)
    && chipText.includes(whoName.split(' ')[0]), chipText || '(no chip)');

  // The follow-up stops nagging the manager, because somebody has it.
  const stillNagging = await page.evaluate(async (id) => {
    const r = await (await fetch('/api/followups')).json();
    return (r.items || []).filter((i) => Number(i.site_id) === Number(id)).length;
  }, leadA);
  eqq('and it is off the manager\'s follow-ups', stillNagging, 0);

  // ---- it arrives on their screen ----------------------------------------
  // The assertion the whole feature rests on.
  const theirs = await signIn(browser, callerEmail);
  await theirs.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
  await theirs.waitForTimeout(3000);
  const strip = await theirs.locator('#myFollowups').textContent().catch(() => '');
  const clean = String(strip).replace(/\s+/g, ' ');
  yes('it is on the caller\'s own screen', clean.includes(nameA.slice(0, 18)),
    clean.slice(0, 120));
  yes('with what they were asked to do', /ask for the MA on duty/.test(clean));
  yes('and they can finish it',
    await theirs.locator('#myFollowups .fudone').count() > 0);

  await theirs.locator('#myFollowups .fudone').first().click();
  await theirs.waitForTimeout(2000);
  eqq('finishing it closes the task', psql1(
    `select count(*) from lead_actions where site_id = ${leadA} and closed_at is null`), '0');
  const after = String(await theirs.locator('#myFollowups').textContent().catch(() => ''))
    .replace(/\s+/g, ' ');
  yes('and it leaves their screen', !after.includes(nameA.slice(0, 18)), after.slice(0, 90));
  await theirs.close();

  // ---- intake -------------------------------------------------------------
  await openAssign();
  await page.locator(`#leadList [data-leadintake="${leadB}"]`).click();
  await page.waitForTimeout(1800);
  eqq('sending it to intake is recorded',
    psql1(`select action from lead_actions where site_id = ${leadB} and closed_at is null`),
    'intake');

  const nIntake = Number(psql1("select count(*) from users where role = 'intake' and active"));
  if (nIntake === 1 && intakeEmail) {
    eqq('and it goes to the one person who does intake', psql1(
      `select assigned_to from lead_actions where site_id = ${leadB} and closed_at is null`),
    psql1("select id from users where role = 'intake' and active order by id limit 1"));

    const ip = await signIn(browser, intakeEmail);
    await ip.goto(`${BASE}/intake`, { waitUntil: 'networkidle' });
    await ip.waitForTimeout(3000);
    const istrip = String(await ip.locator('#myFollowups').textContent().catch(() => ''))
      .replace(/\s+/g, ' ');
    yes('and shows up on the intake screen',
      /patient for us|Asked of you/.test(istrip), istrip.slice(0, 110));
    await ip.close();
  } else {
    ok(`${nIntake} people do intake, so it stays unowned`);
  }

  yes('no console errors for the manager', page.__errors.length === 0,
    page.__errors.slice(0, 2).join(' | '));

  await browser.close();
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
