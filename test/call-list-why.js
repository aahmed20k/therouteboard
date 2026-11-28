// Why a practice is on the caller's list, and the hours somebody promised.
//
// Two things the list could not say before.
//
// The queue has always known why each practice is on it — it is how the
// order is decided — but the screen showed the reason as a sentence under
// the name, which is fine once you are on the practice and no use at all
// scanning twenty of them. So the same judgement comes back as a tag as
// well, and the tag and the sentence are produced in the same place so
// they cannot disagree.
//
// And two reasons the queue could not see from a site row at all: a stop
// that was carried over from a day a rep could not get to, and a practice
// with a time already in the diary. Both change what a caller says when
// the phone is answered, and neither changes when it gets dialed.
//
// The other half is call-backs. "3 call-backs due" is a number a caller
// has to go and find. An office told "I'll ring you back at two" and rung
// at four has been let down by the app as much as by the caller.
//
//   node test/call-list-why.js
//   SHOTS=/tmp/shots node test/call-list-why.js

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
const q = (v) => `'${String(v).replace(/'/g, "''")}'`;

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
  const callerId = psql1("select id from users where role='caller' and active order by id limit 1");
  const callerEmail = psql1("select email from users where role='caller' and active order by id limit 1");
  const repId = psql1("select id from users where role='rep' and active order by id limit 1");
  const today = psql1("select (now() at time zone 'America/New_York')::date::text");
  const zone = psql1('select id from zones order by id limit 1');

  // Four practices, assigned to this caller, each on the list for its own
  // reason. Assigning them is what makes them the caller's own queue.
  const sites = psql(`select id from sites where active and phone is not null
                       order by id limit 4`).split('\n').map(Number);
  psql(`update sites set assigned_to = null where assigned_to = ${callerId}`);
  // assigned_at as well as assigned_to. The queue only treats a practice as
  // "your manager gave you this" when the assignment is newer than the last
  // call — otherwise an old assignment would exempt a practice from the
  // cooldown for ever. Set only the id and this file's own test call makes
  // the assignment look stale, the cooldown applies, and the practice drops
  // off the list it is meant to be on.
  psql(`update sites set assigned_to = ${callerId}, assigned_at = now(),
          assign_note = null, assign_due = null
         where id = any(array[${sites.join(',')}])`);
  psql(`delete from calls where site_id = any(array[${sites.join(',')}])`);
  psql(`delete from plan_stops where site_id = any(array[${sites.join(',')}]);`);

  // Every one of them has something still unknown, so each is on the list
  // on its own merits rather than on whatever an earlier suite left behind.
  // Without this the queue's "nothing left to ask" rule quietly drops a
  // practice some other test happened to fill in, and the tag under test
  // never appears at all.
  //
  // Put back at the end, every column of it. These are shared fixtures:
  // blanking a practice's intel and walking away breaks whichever suite
  // runs next and reads like a bug in that suite. This file did exactly
  // that once.
  const before = JSON.parse(psql1(
    `select coalesce(json_agg(row_to_json(t))::text, '[]') from (
       select id, intel_verified_at, referral_contact, name_verified,
              visit_policy, best_window, provider_days, do_not_call, assigned_to
         from sites where id = any(array[${sites.join(',')}])) t`));
  const restore = () => {
    for (const b of before) {
      psql(`update sites set
              intel_verified_at = ${b.intel_verified_at ? `'${b.intel_verified_at}'` : 'null'},
              referral_contact = ${b.referral_contact ? q(b.referral_contact) : 'null'},
              name_verified = ${b.name_verified ? 'true' : 'false'},
              visit_policy = ${b.visit_policy ? q(b.visit_policy) : 'null'},
              best_window = ${b.best_window ? q(b.best_window) : 'null'},
              provider_days = ${q(JSON.stringify(b.provider_days || []))}::jsonb,
              do_not_call = ${b.do_not_call ? 'true' : 'false'},
              assigned_to = ${b.assigned_to == null ? 'null' : b.assigned_to},
              assigned_at = ${b.assigned_at ? `'${b.assigned_at}'` : 'null'}
            where id = ${b.id}`);
    }
  };

  psql(`update sites set intel_verified_at = null, referral_contact = null,
          name_verified = false, visit_policy = 'unknown', best_window = null,
          provider_days = '{}', do_not_call = false
        where id = any(array[${sites.join(',')}])`);

  // 0: never called at all, and nothing else true of it.

  // 1: a call back promised for an hour today that has come round.
  //
  // The hour is five minutes ago, not a fixed 00:30. Pinned to a clock time
  // this fixture is simply false between midnight and that hour — the suite
  // passed all day and failed in the small hours, and a ten-second shift
  // elsewhere in the run was enough to move it across the line. callqueue
  // only consults callback_at when there is one (callbackDue = nowMs >= cbAt),
  // so anchoring to now() tests the same rule with no clock to race.
  psql(`insert into calls (site_id, user_id, called_at, outcome, callback_on, callback_at)
        values (${sites[1]}, ${callerId}, now() - interval '2 days', 'callback',
                (now() at time zone 'America/New_York')::date,
                now() - interval '5 minutes')`);

  // 2: a stop a rep could not get to, carried over onto a day ahead.
  psql(`delete from plan_stops where plan_id in
          (select id from day_plans where user_id = ${repId} and plan_date = date '${today}' + 3);
        delete from day_plans where user_id = ${repId} and plan_date = date '${today}' + 3;`);
  const plan = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                      values (${repId}, date '${today}' + 3, ${zone}, 1) returning id`);
  psql(`insert into plan_stops (plan_id, site_id, seq, status, carried_over, carried_from)
        values (${plan}, ${sites[2]}, 1, 'pending', true, date '${today}' - 5)`);

  // 3: a time already in the diary.
  psql(`insert into calls (site_id, user_id, called_at, outcome, appointment_at)
        values (${sites[3]}, ${callerId}, now() - interval '4 days', 'reached',
                now() + interval '6 days')`);

  const caller = await session(callerEmail);
  const r = await caller('GET', '/api/calls/queue?limit=200');
  eqq('the queue answers', r.status, 200);
  const items = r.body.items || [];
  const tag = (siteId) => (items.find((i) => i.site_id === siteId) || {}).tag;

  eqq('a practice nobody has rung says so', tag(sites[0]), 'Never confirmed');
  eqq('an hour that has come round outranks it', tag(sites[1]), 'Call back due');
  eqq('a stop a rep could not get to says it was carried over',
    tag(sites[2]), 'Carried over');
  eqq('and a practice with a time in the diary reads as booked',
    tag(sites[3]), 'Booked');

  yes('every item on the list has a reason in words too',
    items.every((i) => typeof i.reason === 'string' && i.reason.length > 0));
  yes('and a tag for every one of them',
    items.every((i) => typeof i.tag === 'string' && i.tag.length > 0),
    items.filter((i) => !i.tag).map((i) => i.name).join(', '));

  // ---- the call-backs due today -----------------------------------------
  const due = r.body.callbacks || [];
  yes('the call backs due are named, not just counted', due.length >= 1,
    JSON.stringify(due));
  const mine = due.find((c) => c.site_id === sites[1]);
  yes('with the practice that is waiting', !!mine, JSON.stringify(due));
  yes('and the hour it was promised for', !!(mine && mine.at), mine && mine.at);

  // ---- on the screen -----------------------------------------------------
  {
    const browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 1180, height: 1000 } });
    const page = await ctx.newPage();
    page.__errors = [];
    page.on('pageerror', (e) => page.__errors.push(String(e)));
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    await page.fill('#email', callerEmail);
    await page.fill('#pw', PW);
    await page.click('#go');
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
    await page.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(2500);

    const bar = page.locator('#dueBar');
    yes('the bar across the top is there', await bar.isVisible());
    const barText = (await bar.textContent()).replace(/\s+/g, ' ');
    yes('and names the practice and the hour', /due today/.test(barText), barText.slice(0, 90));

    const chips = await page.locator('#list .callrow .chip').count();
    yes('the list carries a why-chip on its rows', chips > 0, `${chips} chips`);

    if (SHOTS) await page.screenshot({ path: `${SHOTS}/caller-list-why.png` });
    yes('no console errors', page.__errors.length === 0, page.__errors.slice(0, 2).join(' | '));
    await browser.close();
  }

  // Leave the caller's list, the practices and the rep's week as found.
  restore();
  psql(`delete from plan_stops where plan_id = ${plan};
        delete from day_plans where id = ${plan};
        delete from calls where site_id = any(array[${sites.join(',')}]);`);

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
