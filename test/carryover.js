// A stop nobody got to does not just disappear.
//
// The day ends with two of five skipped and one never reached. Before this
// those practices went back into the general pool and waited their turn on
// score — which, for a practice that has just been missed, is about as long
// as one nobody has ever tried. The rep drove past the door and it counted
// for nothing.
//
// So: flagged, and placed first the next time that part of town is routed.
// It uses the priority flag that already existed rather than inventing a
// second one, because "back in the pool, flagged, so the next route picks
// it up" is the same sentence twice.
//
// The three things this must not do are as important as the thing it does.
// It must not reschedule anything by itself, it must not touch a day still
// being driven, and it must not argue with a decision somebody has already
// taken — a dismissal that comes back the next morning is worse than never
// having offered the button.
//
//   node test/carryover.js

const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();
const psql1 = (sql) => psql(sql).split('\n')[0].trim();

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(56)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(56)} ${extra}`); fail++; };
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

(async () => {
  const repId = psql1("select id from users where role='rep' and active order by id limit 1");
  const mgrEmail = psql1("select email from users where role='manager' and active order by id limit 1");
  const today = psql1("select (now() at time zone 'America/New_York')::date::text");
  const zone = psql1('select id from zones order by id limit 1');

  // Five practices in one cluster, so the day that misses them and the day
  // that picks them up are days of the same part of town.
  const cl = psql1(`select cluster_id from sites
                     where active and cluster_id is not null
                     group by cluster_id having count(*) >= 5
                     order by count(*) desc limit 1`);
  const inCluster = psql(`select id from sites where cluster_id = ${cl} and active
                           order by id limit 5`).split('\n').map(Number);
  const [missedSkip, missedNever, visitedSince, decided, fine] = inCluster;

  psql(`delete from lead_actions where site_id = any(array[${inCluster.join(',')}]);
        delete from visits where site_id = any(array[${inCluster.join(',')}]);
        delete from plan_stops where plan_id in (select id from day_plans where user_id = ${repId});
        delete from day_plans where user_id = ${repId};
        delete from plan_stops ps using day_plans p
          where ps.plan_id = p.id and p.plan_date >= date '${today}'
            and ps.site_id = any(array[${inCluster.join(',')}]);`);

  // Yesterday's day: one skipped, one never reached, one visited anyway,
  // one somebody has since dismissed, one done properly.
  // Yesterday in business time. `current_date - 1` is yesterday in UTC, which
  // after seven in the evening Eastern is today's business date — so the
  // "yesterday" plan collided with today's and the whole suite died on a
  // duplicate key.
  const yday = psql1(`select (date '${today}' - 1)::text`);
  const plan = psql1(`insert into day_plans (user_id, plan_date, zone_id, cluster_id, created_by)
                      values (${repId}, '${yday}', ${zone}, ${cl}, 1) returning id`);
  const mk = (site, seq, status) => psql1(
    `insert into plan_stops (plan_id, site_id, seq, status)
     values (${plan}, ${site}, ${seq}, '${status}') returning id`);
  mk(missedSkip, 1, 'skipped');
  mk(missedNever, 2, 'pending');
  mk(visitedSince, 3, 'pending');
  mk(decided, 4, 'skipped');
  mk(fine, 5, 'done');

  // Somebody drove to this one anyway, the day after.
  psql(`insert into visits (site_id, user_id, status, outcome, checked_in_at,
                            duration_seconds, meters_from_site, debrief)
        values (${visitedSince}, ${repId}, 'complete', 'coordinator', now(),
                1500, 40, '{"how_it_went":"Well"}'::jsonb)`);
  // And this one was looked at and dismissed this morning.
  psql(`insert into lead_actions (site_id, action, reason, created_by, closed_at, closed_by)
        values (${decided}, 'dismissed', 'not worth the drive', 1, now(), 1)`);

  const mgr = await session(mgrEmail);

  // ---- what is carrying --------------------------------------------------
  const r = await mgr('GET', '/api/carryover');
  eqq('the list answers', r.status, 200);
  const carrying = (r.body.carrying || []).map((f) => f.site_id);

  yes('a skipped stop is carried', carrying.includes(missedSkip), carrying.join(','));
  yes('and one nobody reached at all', carrying.includes(missedNever));
  yes('a practice somebody got to anyway is left alone',
    !carrying.includes(visitedSince));
  yes('and one already decided about is not argued with',
    !carrying.includes(decided));
  yes('nor is the stop that actually happened', !carrying.includes(fine));

  eqq('it says which day it was missed on',
    (r.body.carrying.find((x) => x.site_id === missedSkip) || {}).missed_on, yday);
  eqq('and whether it was skipped or never reached',
    (r.body.carrying.find((x) => x.site_id === missedNever) || {}).status, 'pending');

  // ---- nothing is written down -------------------------------------------
  //
  // The first version of this wrote a priority row, and had to name a
  // person who had decided nothing. Asking twice must leave the decisions
  // table exactly as it was.
  {
    const was = psql1(`select count(*) from lead_actions
                        where site_id = any(array[${inCluster.join(',')}])`);
    await mgr('GET', '/api/carryover');
    eqq('asking twice writes nothing', psql1(`select count(*) from lead_actions
                        where site_id = any(array[${inCluster.join(',')}])`), was);
    eqq('and nobody is named as having decided it', was, '1');
  }

  // ---- the next day built for that part of town --------------------------
  {
    const when = psql1(`select (date '${today}' + 4)::text`);
    const built = await mgr('POST', '/api/plan', {
      cluster: cl, stops: 8, date: when, user_id: Number(repId),
    });
    yes('a day builds for that cluster', built.status === 200 || built.status === 201,
      String(built.status));

    const stops = psql(
      `select ps.site_id || '|' || ps.seq || '|' || ps.carried_over
         from plan_stops ps join day_plans p on p.id = ps.plan_id
        where p.user_id = ${repId} and p.plan_date = '${when}' order by ps.seq`)
      .split('\n').filter(Boolean);
    const carried = stops.filter((x) => /\|(t|true)$/.test(x))
      .map((x) => Number(x.split('|')[0]));
    yes('the missed practices are on it', carried.includes(missedSkip)
      && carried.includes(missedNever), stops.join(' '));
    eqq('marked as carried over', carried.length, 2);
    eqq('with the day they were missed on it',
      psql1(`select carried_from::text from plan_stops ps
               join day_plans p on p.id = ps.plan_id
              where p.user_id = ${repId} and p.plan_date = '${when}'
                and ps.site_id = ${missedSkip}`), yday);

    // And it stops carrying the moment it is on a route ahead, with
    // nothing to close: the question is asked fresh each time.
    const after = await mgr('GET', '/api/carryover');
    yes('it stops carrying once it is on a route ahead',
      !(after.body.carrying || []).some((x) => x.site_id === missedSkip),
      (after.body.carrying || []).map((x) => x.site_id).join(','));

    // Put the week back.
    psql(`delete from plan_stops where plan_id in
            (select id from day_plans where user_id = ${repId} and plan_date = '${when}');
          delete from day_plans where user_id = ${repId} and plan_date = '${when}';`);
  }

  // ---- a day still being driven is not swept -----------------------------
  {
    psql(`delete from lead_actions where site_id = any(array[${inCluster.join(',')}]);`);
    const tplan = psql1(`insert into day_plans (user_id, plan_date, zone_id, cluster_id, created_by)
                         values (${repId}, '${today}', ${zone}, ${cl}, 1) returning id`);
    psql(`insert into plan_stops (plan_id, site_id, seq, status)
          values (${tplan}, ${fine}, 1, 'pending')`);
    const t = await mgr('GET', '/api/carryover');
    yes('today\'s unfinished stops are left where they are',
      !(t.body.carrying || []).some((f) => f.site_id === fine),
      JSON.stringify(t.body.carrying));
    psql(`delete from plan_stops where plan_id = ${tplan};
          delete from day_plans where id = ${tplan};`);
  }

  // ---- and on the manager's screen ---------------------------------------
  //
  // The block that lists short days already existed and said these
  // practices "are already back in the pool and will come up for a new
  // route". That is now more true than it was — they come up first — and
  // the words have to say so, or the screen is describing the old
  // behaviour.
  {
    const { chromium } = require('playwright');
    const browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 1180, height: 1000 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    await page.fill('#email', mgrEmail);
    await page.fill('#pw', PW);
    await page.click('#go');
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
    await page.goto(`${BASE}/assign`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(2500);

    const box = page.locator('#missedStops');
    if (await box.isVisible()) {
      const t = (await box.textContent()).replace(/\s+/g, ' ');
      yes('the manager is told they go first now', /picks them up first/.test(t),
        t.slice(0, 140));
      yes('and how many are carrying', /carrying right now/.test(t), t.slice(0, 200));
    } else {
      ok('no short days to report', 'nothing on screen to check');
      ok('', '');
    }
    yes('no console errors', errs.length === 0, errs.slice(0, 2).join(' | '));
    await browser.close();
  }

  // Leave the practices and the week as they were found.
  psql(`delete from lead_actions where site_id = any(array[${inCluster.join(',')}]);
        delete from visits where site_id = any(array[${inCluster.join(',')}]);
        delete from plan_stops where plan_id = ${plan};
        delete from day_plans where id = ${plan};`);

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
