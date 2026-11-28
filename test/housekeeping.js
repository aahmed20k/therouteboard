require('dotenv').config();
// Three things that were quietly wrong and cost nothing to leave wrong.
//
// A daily notice that a deploy cancelled. Twenty-five megabyte uploads that
// were never cleared away. And a route builder that, given no territory,
// built a day across the whole county.
//
// None of them would ever have produced a bug report. The notice simply did
// not arrive on the days somebody pushed; the disk filled a file at a time;
// the all-county day only happened to somebody calling the API directly.
// They are the kind of thing that is only ever found by looking.
//
//   node test/housekeeping.js

const fs = require('fs');
const os = require('os');
const path = require('path');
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
  // ---- the daily notice a deploy used to cancel -------------------------
  //
  // It was a bare 24-hour interval with no run at boot. Render restarts the
  // process on every push, which reset the timer, so on any day with a
  // deploy the notice was skipped — and it fired at whatever hour the last
  // deploy happened to be. Now it asks the clock twice an hour and records
  // the day it ran, so a restart can neither lose it nor repeat it.
  {
    const stuck = require('../src/stuck');
    const db = require('../src/db');

    eqq('it runs at eight, business time', stuck.HOUR, 8);
    yes('and knows what the business clock says',
      Number.isFinite(stuck.businessHour()), String(stuck.businessHour()));
    yes('and which business day it is',
      /^\d{4}-\d{2}-\d{2}$/.test(stuck.businessDay()), stuck.businessDay());

    // Outside the hour it does nothing, whatever else is true.
    psql("delete from settings where key = 'stuck_last_check'");
    const off = await stuck.daily({ notify: null });
    if (stuck.businessHour() === stuck.HOUR) {
      ok('it is eight o\'clock, so it ran', JSON.stringify(off).slice(0, 40));
    } else {
      eqq('outside the hour it does not run', off.skipped, 'not eight yet');
      eqq('and records nothing',
        psql1("select count(*) from settings where key = 'stuck_last_check'"), '0');
    }

    // Forced, it runs and leaves its mark — and a second forced run is the
    // manager pressing the button again, which is allowed.
    const first = await stuck.daily({ notify: null, force: true });
    yes('forced, it runs', first && first.skipped === undefined,
      JSON.stringify(first).slice(0, 60));
    const today = stuck.businessDay();
    eqq('and writes down the day it looked',
      psql1(`select value->>'date' from settings where key = 'stuck_last_check'`), today);

    // The guard: once today is recorded, the timer firing again does nothing.
    const again = await stuck.daily({ notify: null });
    yes('the timer firing again today is a no-op',
      again.skipped === 'already looked today' || again.skipped === 'not eight yet',
      JSON.stringify(again));

    await db.pool.end().catch(() => {});
  }

  // ---- uploads nobody committed ----------------------------------------
  {
    const sweep = require('../src/tmpsweep');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-sweep-'));

    // Two abandoned uploads, one of them old enough to go, plus files that
    // must survive: a recent upload a commit may still arrive for, and
    // somebody else's file that merely lives in the same directory.
    const mk = (name, ageMs, bytes = 1024) => {
      const f = path.join(dir, name);
      fs.writeFileSync(f, Buffer.alloc(bytes));
      const when = new Date(Date.now() - ageMs);
      fs.utimesSync(f, when, when);
      return f;
    };
    const old = mk('a'.repeat(32), 3 * 60 * 60 * 1000, 25 * 1024);
    const fresh = mk('b'.repeat(32), 5 * 60 * 1000);
    const notOurs = mk('important-backup.sql', 9 * 60 * 60 * 1000);
    const alsoNotOurs = mk(`${'c'.repeat(32)}.xlsx`, 9 * 60 * 60 * 1000);

    const r = sweep.sweep({ dir });
    eqq('the abandoned upload is gone', fs.existsSync(old), 'false');
    eqq('one that may still be committed is kept', fs.existsSync(fresh), 'true');
    eqq('and somebody else\'s file is not touched', fs.existsSync(notOurs), 'true');
    eqq('nor is a name that only looks like ours',
      fs.existsSync(alsoNotOurs), 'true');
    eqq('it reports what it removed', r.removed.length, 1);
    yes('and how much space that was', r.bytes >= 25 * 1024, String(r.bytes));

    // Sweeping again finds nothing and says so rather than erroring.
    const twice = sweep.sweep({ dir });
    eqq('a second sweep removes nothing', twice.removed.length, 0);

    fs.rmSync(dir, { recursive: true, force: true });
    const gone = sweep.sweep({ dir });
    eqq('a missing directory is not a crash', gone.removed.length, 0);
  }

  // ---- a day with no territory -----------------------------------------
  //
  // With neither cluster nor zone this took the best eight practices in the
  // whole book: 150 miles and five and a quarter hours of driving for eight
  // conversations. It picks the cluster worth the most today instead, and
  // says which one it picked.
  {
    const mgrEmail = psql1("select email from users where role='manager' and active order by id limit 1");
    const repId = psql1("select id from users where role='rep' and active order by id limit 1");
    const when = psql1('select (current_date + 12)::text');
    const mgr = await session(mgrEmail);

    psql(`delete from plan_stops where plan_id in
            (select id from day_plans where user_id = ${repId} and plan_date = '${when}');
          delete from day_plans where user_id = ${repId} and plan_date = '${when}';`);

    const r = await mgr('POST', '/api/plan',
      { stops: 8, date: when, user_id: Number(repId) });
    yes('a day builds with no territory given',
      r.status === 200 || r.status === 201, String(r.status));
    yes('and says which part of town it chose', !!(r.body || {}).chose_cluster,
      JSON.stringify((r.body || {}).chose_cluster));

    const planId = psql1(`select id from day_plans where user_id = ${repId}
                           and plan_date = '${when}'`);
    eqq('the day records that cluster',
      psql1(`select cluster_id from day_plans where id = ${planId}`),
      String((r.body.chose_cluster || {}).id));
    const spread = psql1(
      `select count(distinct s.cluster_id) from plan_stops ps
         join sites s on s.id = ps.site_id where ps.plan_id = ${planId}`);
    eqq('and every stop on it is in one cluster', spread, '1');

    // Which is the point: one cluster is a morning's walk, not a county.
    //
    // Measured as how far apart the stops actually are, rather than by
    // counting zones. Zones stopped being counties when the territory was cut
    // into county *sections* — "Hamilton Co — south" and "Hamilton Co —
    // southeast" are two zones and one county — so 13 of the 45 clusters span
    // two zone names while still being a few minutes' drive end to end. Two
    // of them do cross a real county line, because the line runs through the
    // middle of a tight group of practices and the group is the thing that
    // matters. Counting zones failed on any of those 13 for a reason that had
    // nothing to do with whether the day was drivable.
    const spreadMi = Number(psql1(
      `select coalesce(max(
          3959 * acos(least(1, greatest(-1,
            sin(radians(a.lat)) * sin(radians(b.lat))
            + cos(radians(a.lat)) * cos(radians(b.lat))
              * cos(radians(a.lng - b.lng)))))), 0)
         from plan_stops pa join sites a on a.id = pa.site_id
         join plan_stops pb on pb.plan_id = pa.plan_id
         join sites b on b.id = pb.site_id
        where pa.plan_id = ${planId} and a.lat is not null and b.lat is not null`));
    yes('so the day stays in one part of town',
      spreadMi <= 20, `${spreadMi.toFixed(1)} mi end to end`);

    psql(`delete from plan_stops where plan_id = ${planId};
          delete from day_plans where id = ${planId};`);
  }

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
