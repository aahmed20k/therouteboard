// A rep's own week, line by line.
//
// The card says "70 points this week". The question it does not answer is
// the one a rep actually has: I did five stops, where did they go. A ledger
// alone cannot answer it, because the stops that earned nothing have no
// ledger row — so a week with three four-minute visits in it reads as one
// line and a shrug, and the rep concludes the app lost their work.
//
// So this list carries the unearned visits too, at zero, with the reason
// the award did not fire. That is the whole point of the screen, and it is
// the only part of it worth a test: the earned lines are arithmetic the
// ledger already checks.
//
//   node test/points/my-week.js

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
  const repEmail = psql1("select email from users where role='rep' and active order by id limit 1");
  const repId = psql1("select id from users where role='rep' and active order by id limit 1");
  const sites = psql(`select id, name from sites where active and lat is not null
                       order by id limit 3`).split('\n').map((r) => r.split('|'));

  psql(`delete from pts_ledger where user_id = ${repId};
        delete from visits where user_id = ${repId};`);
  psql(`update sites set tier = 'B' where id in (${sites.map((s) => s[0]).join(',')})`);

  // One that counted, one too short, one too far away. The second and third
  // are the reason this endpoint exists.
  const mk = (siteId, secs, metres, daysAgo) => psql1(
    `insert into visits (site_id, user_id, status, outcome, checked_in_at,
                         started_at, ended_at, duration_seconds, meters_from_site,
                         contact_role, debrief)
     values (${siteId}, ${repId}, 'complete', 'coordinator',
             now() - interval '${daysAgo} days', now() - interval '${daysAgo} days',
             now() - interval '${daysAgo} days', ${secs}, ${metres},
             'referral coordinator', '{"how_it_went":"Well"}'::jsonb)
     returning id`);

  const good = mk(sites[0][0], 1500, 40, 1);
  mk(sites[1][0], 240, 40, 2);      // four minutes
  mk(sites[2][0], 1800, 3000, 3);   // two miles from the door
  // The ledger rows the live path would have written for the good one.
  psql(`insert into pts_ledger (user_id, rule_key, points, source_type, source_id, occurred_on)
        values (${repId}, 'visit_verified', 5, 'visit', ${good},
                (now() - interval '1 day')::date)`);

  const rep = await session(repEmail);
  const r = await rep('GET', '/api/points/me/week');
  eqq('the week answers', r.status, 200);
  const lines = r.body.lines || [];

  const named = (idx) => lines.filter((l) => l.site_name === sites[idx][1]);

  yes('the visit that counted is on the list', named(0).some((l) => l.points === 5),
    JSON.stringify(named(0)));
  yes('and so is the one that was too short', named(1).length === 1, JSON.stringify(named(1)));
  eqq('at nothing', (named(1)[0] || {}).points, 0);
  yes('with the reason given', /ten minutes/.test((named(1)[0] || {}).why || ''),
    (named(1)[0] || {}).why);

  yes('and the one logged from two miles away', named(2).length === 1);
  yes('with its own reason', /geofence|GPS/.test((named(2)[0] || {}).why || ''),
    (named(2)[0] || {}).why);

  eqq('the total counts only what was earned', r.body.week_total, 5);
  yes('every line says which practice it was',
    lines.every((l) => !!l.site_name), JSON.stringify(lines.map((l) => l.site_name)));

  // Somebody else's week is not on offer, and neither is anybody's to a
  // stranger. The endpoint takes no user at all — it is "me" by
  // construction — so the only thing left to prove is that it needs a
  // session. Asked without a second account on purpose: this ran as a
  // manager once and failed with a 401 somewhere in the middle of a long
  // suite, which said nothing about the endpoint and everything about
  // whatever had happened to that account three files earlier.
  const anon = await fetch(`${BASE}/api/points/me/week`);
  eqq('a stranger gets nothing', anon.status, 401);
  const withUser = await rep('GET', `/api/points/me/week?user_id=1`);
  eqq('and asking for somebody else still gets your own', withUser.status, 200);
  yes('with your own lines in it',
    (withUser.body.lines || []).some((l) => l.site_name === sites[0][1]),
    JSON.stringify((withUser.body.lines || []).map((l) => l.site_name)));

  psql(`delete from pts_ledger where user_id = ${repId};
        delete from visits where user_id = ${repId};`);

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
