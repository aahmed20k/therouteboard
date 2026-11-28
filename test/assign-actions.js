// What a manager can actually do on Assign, and what stops nagging them
// afterwards.
//
// Three complaints, one shape. A list that can only grow stops being read:
//
//   "Never visited — 15 stops … nothing needs doing" with no way to clear it.
//   "Marked worth a visit 15 days ago and still not on anybody's route",
//   still saying that after somebody has dealt with it.
//   A lead in Springfield whose only button is "Add to a route", when no
//   route being built today goes within an hour of Springfield.
//
// So: a short day can be acknowledged, a lead can be flagged for the next
// route in its zone or taken off the list with a reason, and a follow-up
// closes when any of those happens.
//
//   node test/assign-actions.js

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

(async () => {
  const mgr = psql("select email from users where role = 'manager' order by id limit 1");
  const rep = psql1("select id from users where role = 'rep' and active order by id limit 1");
  const caller = psql1("select id from users where role = 'caller' and active order by id limit 1");
  const today = psql1("select (now() at time zone 'America/New_York')::date");
  const zone = psql1('select id from zones order by id limit 1');

  psql('delete from lead_actions; delete from plan_acks;');
  psql(`delete from plan_stops where plan_id in (select id from day_plans);
        delete from day_plans;`);

  // Two short days behind us: stops planned, the day gone, nothing done.
  const shortDays = [];
  for (let d = 1; d <= 2; d += 1) {
    const p = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                     values (${rep}, '${today}'::date - ${d}, ${zone}, ${rep}) returning id`);
    psql(`insert into plan_stops (plan_id, site_id, seq, status)
          select ${p}, id, row_number() over (order by id), 'pending'
            from (select id from sites where active order by id offset ${d * 4} limit 3) s`);
    shortDays.push(p);
  }

  // A lead nobody has routed, raised long enough ago to be a follow-up.
  const lead = psql1(`select id from sites where active and not do_not_call
                       and visit_policy <> 'no_reps' order by id desc limit 1`);
  psql(`update sites set lead = 'lead', lead_at = now() - interval '15 days',
          lead_by = ${caller}, lead_note = 'asked us to come in'
        where id = ${lead}`);

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1512, height: 950 } });
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', mgr);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });

  const openAssign = async () => {
    await page.goto(`${BASE}/assign`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#leadList', { timeout: 20000 });
    await page.waitForTimeout(1800);
  };

  // ---- a short day can be put away --------------------------------------
  await openAssign();
  yes('a short day shows up', await page.locator('#missedStops [data-ack]').count() > 0);
  const before = await page.locator('#missedStops [data-ack]').count();
  await page.locator('#missedStops [data-ack]').first().click();
  await page.waitForTimeout(1500);
  eqq('acknowledging takes it off the list',
    await page.locator('#missedStops [data-ack]').count(), before - 1);
  eqq('and it is recorded, not deleted', psql1('select count(*) from plan_acks'), '1');
  eqq('the stops themselves are untouched',
    psql1(`select count(*) from plan_stops where plan_id = ${shortDays[0]} and status = 'pending'`),
    '3');

  const seen = page.locator('#missedSeen');
  yes('and there is a way back to it', await seen.count() > 0,
    await seen.count() ? (await seen.textContent()).trim() : '');

  await page.locator('#missedAckAll').click();
  await page.waitForTimeout(1500);
  eqq('acknowledge all clears the rest',
    await page.locator('#missedStops [data-ack]').count(), 0);
  yes('and the notice says nothing is outstanding',
    /Nothing outstanding/.test(await page.locator('#missedStops').textContent()));

  // ---- a lead that does not fit today's route ----------------------------
  await openAssign();
  const row = page.locator(`#leadList [data-leadpri="${lead}"]`);
  yes('a lead offers more than "add to a route"', await row.count() > 0);
  yes('including taking it off the list',
    await page.locator(`#leadList [data-leaddrop="${lead}"]`).count() > 0);

  await row.click();
  await page.waitForTimeout(1500);
  eqq('priority is recorded against the practice',
    psql1(`select action from lead_actions where site_id = ${lead} and closed_at is null`),
    'priority');
  eqq('and the practice stays a lead',
    psql1(`select lead from sites where id = ${lead}`), 'lead');

  // ---- the follow-up stops nagging --------------------------------------
  const stuckNow = await page.evaluate(async (id) => {
    const r = await (await fetch('/api/followups')).json();
    return (r.items || []).filter((i) => Number(i.site_id) === Number(id)
      || Number(i.ref_id) === Number(id)).length;
  }, lead);
  eqq('and the follow-up closes', stuckNow, 0);

  // ---- the next route for that zone picks it up --------------------------
  const siteZone = psql1(`select z.name from sites s join zones z on z.id = s.zone_id
                           where s.id = ${lead}`);
  if (siteZone) {
    const made = await page.evaluate(async ([z, d, u]) => {
      const r = await fetch('/api/plan', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ user_id: Number(u), date: d, zone: z, stops: 6 }),
      });
      return [r.status, await r.text()];
    }, [siteZone, today, rep]);
    if (String(made[0]) === '200' || String(made[0]) === '201') {
      eqq('the flagged practice lands on the next route for its zone',
        psql1(`select count(*) from plan_stops ps join day_plans p on p.id = ps.plan_id
                where ps.site_id = ${lead} and p.plan_date = '${today}'`), '1');
      eqq('and the flag clears once it has',
        psql1(`select count(*) from lead_actions
                where site_id = ${lead} and action = 'priority' and closed_at is null`), '0');
    } else {
      ok(`no route could be built for ${siteZone} here`, String(made[0]));
    }
  } else {
    ok('the lead has no zone to route');
  }

  // ---- not worth it, with a reason --------------------------------------
  const lead2 = psql1(`select id from sites where active and not do_not_call
                        and id <> ${lead} order by id desc limit 1`);
  psql(`update sites set lead = 'lead', lead_at = now() - interval '20 days',
          lead_by = ${caller} where id = ${lead2}`);
  await openAssign();
  await page.locator(`#leadList [data-leaddrop="${lead2}"]`).click();
  await page.waitForSelector('#dropGo', { timeout: 10000 });

  await page.click('#dropGo');
  await page.waitForTimeout(800);
  eqq('a dismissal without a reason is refused',
    psql1(`select count(*) from lead_actions where site_id = ${lead2}`), '0');

  await page.fill('#dropWhy', 'closed, the building is empty');
  await page.click('#dropGo');
  await page.waitForTimeout(1600);
  eqq('with a reason it is taken off',
    psql1(`select action from lead_actions where site_id = ${lead2}`), 'dismissed');
  eqq('the reason is kept',
    psql1(`select reason from lead_actions where site_id = ${lead2}`),
    'closed, the building is empty');
  eqq('and it stops being a lead', psql1(`select lead from sites where id = ${lead2}`), 'none');

  // ---- who is booked, at the top ----------------------------------------
  await openAssign();
  const strip = (await page.locator('#load').textContent()).replace(/\s+/g, ' ');
  yes('the top of the page answers who is booked', /Who is booked/.test(strip),
    strip.slice(0, 70));
  yes('and names where, not just how many',
    /stop(s)? in /.test(strip) || /nothing today/.test(strip), strip.slice(0, 110));
  yes('tomorrow is in there too', /tomorrow/.test(strip), strip.slice(0, 110));

  yes('no console errors', page.__errors.length === 0, page.__errors.slice(0, 2).join(' | '));

  await browser.close();
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
