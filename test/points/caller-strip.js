// The caller's strip, made of what a caller's week is actually made of.
//
// The rep's card shows a gate about planned stops. A caller never leaves the
// building, so that figure is always nothing, and a card that showed it would
// teach a caller that this feature is not about them.
//
// The one worth having is accuracy. The rep answers "was the caller's info
// right" on every debrief, and until now that answer went nowhere at all —
// which made it one more box on a form whose point nobody could see.
//
// What this checks:
//
//   Accuracy counts the visits where this caller's work was the work being
//   judged: the last call before the visit was theirs.
//   A visit judged against somebody else's call does not land on this
//   caller's figure.
//   It reports the two numbers rather than a percentage, because "90%"
//   invites an argument about the tenth one and "9 of 10" does not.
//   A call back whose hour has not come is not a broken promise.
//   The strip is the add-on's, and the call screen says nothing about it.
//
//   node test/points/caller-strip.js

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
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(56)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(56)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

const made = { calls: [], visits: [] };
function cleanup() {
  // Visits first: a visit lowers a practice's score, and one left behind
  // changes which practices every other suite's queue picks.
  if (made.visits.length) {
    try { psql(`delete from visits where id in (${made.visits.join(',')})`); } catch { /* best effort */ }
  }
  if (made.calls.length) {
    try { psql(`delete from calls where id in (${made.calls.join(',')})`); } catch { /* ditto */ }
  }
}

async function signIn(email) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  if (!r.ok) throw new Error(`login ${r.status}`);
  return r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

(async () => {
  const callerEmail = psql("select email from users where role = 'caller' and active order by id limit 1");
  const caller = psql1(`select id from users where email = '${callerEmail}'`);
  const mgr = psql1("select id from users where role = 'manager' order by id limit 1");
  const rep = psql1("select id from users where role = 'rep' and active order by id limit 1");
  const sites = psql(`select id from sites where active order by id limit 3`)
    .split('\n').map((x) => x.trim());
  const [held, wrong, other] = sites;

  const cookie = await signIn(callerEmail);
  const figures = async () => {
    const r = await fetch(`${BASE}/api/points/me`, { headers: { cookie } });
    return (await r.json()).caller;
  };

  const before = await figures();
  yes('a caller gets a block of their own', !!before, JSON.stringify(before));

  // ---- two visits judged against this caller's calls ---------------------
  const call = (siteId, who, agoHours) => psql1(
    `insert into calls (site_id, user_id, called_at, outcome)
     values (${siteId}, ${who}, now() - interval '${agoHours} hours', 'reached')
     returning id`
  );
  const visit = (siteId, who, agoHours, verdict) => psql1(
    `insert into visits (site_id, user_id, checked_in_at, status, outcome, caller_info)
     values (${siteId}, ${who}, now() - interval '${agoHours} hours', 'complete',
             'coordinator', '${verdict}')
     returning id`
  );

  made.calls.push(call(held, caller, 48));
  made.visits.push(visit(held, rep, 24, 'right'));
  made.calls.push(call(wrong, caller, 48));
  made.visits.push(visit(wrong, rep, 24, 'wrong'));

  let f = await figures();
  eqq('both visits are judged', f.judged - before.judged, 2);
  eqq('one held up', f.held_up - before.held_up, 1);
  eqq('and one did not', f.wrong - before.wrong, 1);

  // ---- somebody else's call is somebody else's figure --------------------
  //
  // The manager rang this one last, so the rep's verdict is about the
  // manager's work, not the caller's. Counting it here would mean a caller's
  // accuracy moved when they had done nothing at all.
  made.calls.push(call(other, caller, 72));
  made.calls.push(call(other, mgr, 48));
  made.visits.push(visit(other, rep, 24, 'wrong'));

  const f2 = await figures();
  eqq('a visit judged against another caller does not count', f2.judged, f.judged);
  eqq('and the wrong count does not move', f2.wrong, f.wrong);

  // ---- a call back whose hour has not come is not a broken promise -------
  const kept = f2.callbacks_kept;
  made.calls.push(psql1(
    `insert into calls (site_id, user_id, called_at, outcome, callback_at)
     values (${held}, ${caller}, now(), 'callback', now() + interval '2 days')
     returning id`
  ));
  const f3 = await figures();
  eqq('a call back still in the future breaks nothing', f3.callbacks_kept, kept);

  // ---- on the screen ------------------------------------------------------
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/tile|favicon|net::/i.test(m.text())) errors.push(m.text());
  });
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', callerEmail);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  await page.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#ptsCall', { timeout: 20000 });
  await page.waitForTimeout(800);

  const strip = (await page.locator('#ptsCall').textContent()).replace(/\s+/g, ' ');
  yes('the strip is on the call screen', await page.locator('#ptsCall').isVisible());
  yes('it reports two numbers, not a percentage',
    /\d+ of \d+ held up/.test(strip) && !/\d+% held/.test(strip), strip.slice(0, 90));
  yes('and the week', /points this week/.test(strip));

  // The call screen itself knows nothing about any of this.
  const html = await (await fetch(`${BASE}/static/js/calls.js`)).text();
  yes('the call screen names no add-on',
    !/pts_|POINTS_ENABLED|points\.js|src\/points/.test(html));
  const page2 = await (await fetch(`${BASE}/calls`, { headers: { cookie } })).text();
  yes('nor does its markup', !/pts_|POINTS_ENABLED/.test(page2));

  yes('nothing threw', !errors.length, errors.slice(0, 2).join(' | ').slice(0, 120));

  await browser.close();
  cleanup();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { cleanup(); console.error(e); process.exit(1); });
