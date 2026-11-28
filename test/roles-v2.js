// Two narrowings, agreed for 2.0.
//
// An owner reads every manager screen and changes nothing. That was almost
// true already — the roles table gives an owner no write permission at all,
// so every write endpoint refused them — but two of the six screens refused
// them as well, and the ones that did open offered buttons that would have
// 403'd. A button that fails when pressed reads as a broken app rather than
// as a boundary.
//
// A rep cannot rebuild a day the manager gave them. Rebuild replaced the
// assigned route with any zone and stop count the rep liked, on their own
// day, with nothing recording that the day driven was not the day given.
// With routes planned three weeks out that is the plan being overwritten
// from the passenger seat. A rep with no route yet can still build one,
// because that takes nothing from anybody.
//
//   node test/roles-v2.js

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
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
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
  const owner = psql1("select email from users where role = 'owner' and active order by id limit 1");
  const repRow = psql("select id || '|' || email from users where role = 'rep' and active order by id limit 1");
  const [repId, repEmail] = repRow.split('|');
  const today = psql1("select (now() at time zone 'America/New_York')::date::text");
  // A zone that has practices in it. `order by id limit 1` used to do, and
  // stopped working when the list moved to counties: the five oldest zones
  // are still rows with every practice reassigned out of them, so the lowest
  // id is now an empty zone and a route built in it is correctly refused.
  const zone = psql1(`select z.name from zones z
                       where exists (select 1 from sites s
                                      where s.zone_id = z.id and s.active)
                       order by z.id limit 1`);
  const zoneId = psql1(`select z.id from zones z where z.name = '${zone.replace(/'/g, "''")}'`);

  const browser = await chromium.launch();

  // ---- the owner can read every manager screen --------------------------
  const op = await signIn(browser, owner);
  const SCREENS = ['/dashboard', '/map', '/assign', '/review', '/manage',
    '/calendar', '/email', '/sites'];
  for (const path of SCREENS) {
    const r = await op.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
    eqq(`an owner can open ${path}`, r && r.status(), 200);
  }

  // ---- and is offered nothing that writes --------------------------------
  await op.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' });
  await op.waitForTimeout(2500);
  yes('the page knows they are read-only',
    await op.evaluate(() => document.body.classList.contains('is-readonly')));
  // :visible, because a control hidden by CSS is still in the DOM and
  // counting it regardless would pass whether or not the hiding works.
  eqq('no "Build a route" button offered',
    await op.locator('a.btn:has-text("Build a route"):visible').count(), 0);

  eqq('and nothing else marked as a write',
    await op.locator('.rw:visible').count(), 0);

  // Every screen, not just this one. Checking only the dashboard is how the
  // Assign screen shipped still offering "Assign a route", "Preview the
  // schedule" and "Create it" to somebody who would get a 403 from all
  // three.
  for (const path of ['/assign', '/manage', '/calendar', '/sites', '/review', '/map']) {
    await op.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
    await op.waitForTimeout(2200);
    eqq(`nothing that writes on ${path}`, await op.locator('.rw:visible').count(), 0);
  }

  // And the two screens that used to be shut are in their nav, not just
  // reachable by typing the URL.
  await op.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' });
  await op.waitForTimeout(1500);
  const tabs = await op.locator('header nav a, nav.tabs a, .nav a')
    .allTextContents().catch(() => []);
  const navText = tabs.join(' ');
  yes('Assign is in the owner\'s nav', /Assign/.test(navText), navText.slice(0, 90));
  yes('and Manage', /Manage/.test(navText));
  eqq('marking the app up is not offered either',
    await op.locator('.nte-fab, button:has-text("Mark up")').count(), 0);

  // ---- and the server refuses anyway -------------------------------------
  // The screens are presentation. This is the part that actually holds.
  const writes = [
    ['POST', '/api/plan', { user_id: Number(repId), zone, stops: 5, date: today }],
    ['POST', '/api/leads/1/action', { action: 'priority' }],
    ['POST', '/api/followups/assign', { item_keys: ['revisit:1'], user_id: null }],
    ['PATCH', '/api/sites/1', { name: 'nope' }],
  ];
  for (const [method, url, body] of writes) {
    const st = await op.evaluate(async ([m, u, b]) => {
      const r = await fetch(u, {
        method: m, headers: { 'content-type': 'application/json' }, body: JSON.stringify(b),
      });
      return r.status;
    }, [method, url, body]);
    yes(`${method} ${url} is refused`, st === 403, String(st));
  }
  yes('no console errors as owner', op.__errors.length === 0, op.__errors.slice(0, 2).join(' | '));
  await op.close();

  // ---- a rep with a route cannot rebuild it ------------------------------
  psql(`delete from plan_stops where plan_id in (select id from day_plans where user_id = ${repId});
        delete from day_plans where user_id = ${repId};`);
  const plan = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                      values (${repId}, '${today}', ${zoneId}, 1) returning id`);
  psql(`insert into plan_stops (plan_id, site_id, seq, status)
        select ${plan}, id, row_number() over (order by id), 'pending'
          from (select id from sites where active and lat is not null order by id limit 4) s`);

  const rp = await signIn(browser, repEmail);
  const refused = await rp.evaluate(async ([z, d]) => {
    const r = await fetch('/api/plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ zone: z, stops: 9, date: d }),
    });
    return [r.status, (await r.json()).error || ''];
  }, [zone, today]);
  // 409, not 403: the request is allowed, the state conflicts. The app
  // already used that code for a day the manager planned; this widens the
  // same rule to a day the rep built themselves rather than adding a second.
  eqq('a rep rebuilding an assigned day is refused', refused[0], 409);
  yes('and told who to ask', /manager/i.test(refused[1]), refused[1]);
  eqq('the route they were given is untouched',
    psql1(`select count(*) from plan_stops where plan_id = ${plan}`), '4');

  await rp.goto(`${BASE}/route`, { waitUntil: 'networkidle' });
  await rp.waitForTimeout(2500);
  const btn = rp.locator('#btnRebuild');
  yes('and the button is not offered',
    (await btn.count()) === 0 || (await btn.isHidden()));

  // ---- a rep with no route can still build one ---------------------------
  // The narrowing is about overwriting somebody's plan, not about stopping a
  // rep from working on a day nobody planned.
  psql(`delete from plan_stops where plan_id = ${plan}; delete from day_plans where id = ${plan};`);
  const built = await rp.evaluate(async ([z, d]) => {
    const r = await fetch('/api/plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ zone: z, stops: 5, date: d }),
    });
    return r.status;
  }, [zone, today]);
  yes('a rep with an empty day can still build one', [200, 201].includes(built), String(built));

  yes('no console errors as rep', rp.__errors.length === 0, rp.__errors.slice(0, 2).join(' | '));

  // ---- and none of this touched the manager -----------------------------
  // Hiding a control for one role is only right if the role that needs it
  // still has it; otherwise this is a feature quietly removed for everyone.
  const mgr = psql1("select email from users where role = 'manager' order by id limit 1");
  const mp = await signIn(browser, mgr);
  await mp.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' });
  await mp.waitForTimeout(2500);
  yes('a manager is not read-only',
    !(await mp.evaluate(() => document.body.classList.contains('is-readonly'))));
  // The mark-up button used to be checked here as evidence a manager is not
  // read-only. The notes add-on was switched off on 2026-11-22, so its absence
  // is now correct and its presence would be the bug — test/notes/notes.sh is
  // what guards that. What a manager can still DO is checked below, by having
  // them build a route, which was always the better evidence.

  const mgrBuild = await mp.evaluate(async ([z, d, u]) => {
    const r = await fetch('/api/plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ zone: z, stops: 5, date: d, user_id: Number(u) }),
    });
    return r.status;
  }, [zone, today, repId]);
  yes('and can still build a rep a route', [200, 201].includes(mgrBuild), String(mgrBuild));
  await mp.close();

  await browser.close();
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
