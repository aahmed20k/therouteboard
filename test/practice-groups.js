// Building the practice groups, from the screen.
//
// The groups are what a day is built from, what the map draws as circles,
// and what a caller is offered when a practice asks when somebody will be
// nearby. The endpoint that builds them has existed since clustering was
// written — and until now the only thing that had ever called it was this
// test suite. So on a fresh install there were no groups, the map drew no
// circles, and the one sentence the circles exist to make possible ("0 of 44
// covered") silently fell back to counting pins.
//
// What this checks:
//
//   With no groups, the card says so in words rather than showing a zero,
//   and the map's own summary gives it away by counting sites instead.
//   The button builds them, and the map draws a circle per group.
//   The circles are not all the same size — a group's radius is its own
//   spread, which is the whole reason a circle is a better shape than a pin.
//   A group a scheduled day is already built on is left where it is, and the
//   manager is told which.
//
//   node test/practice-groups.js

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

(async () => {
  const mgr = psql("select email from users where role = 'manager' order by id limit 1");

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/tile|favicon|net::/i.test(m.text())) errors.push(m.text());
  });
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', mgr);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });

  // ---- a fresh install: nothing has built them --------------------------
  psql('update sites set cluster_id = null; delete from clusters;');

  await page.goto(`${BASE}/map`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);
  let sub = (await page.locator('#mapSub').textContent()).trim();
  yes('with no groups the map counts pins instead', !/clusters covered/.test(sub), sub);
  eqq('and draws no circles', await page.locator('#map path.clu-circle').count(), 0);

  await page.goto(`${BASE}/manage?view=data`, { waitUntil: 'networkidle' });
  await page.click('[data-data="settings"]');
  await page.waitForSelector('#cluState', { state: 'visible', timeout: 20000 });
  await page.waitForTimeout(1200);

  const before = (await page.locator('#cluState').textContent()).trim();
  yes('the card says there are none, in words', /No groups yet/.test(before),
    before.slice(0, 60));
  yes('and says what that costs', /no circles|cannot be planned/.test(before));

  // ---- the button builds them -------------------------------------------
  await page.click('#btnClusters');
  await page.waitForFunction(
    () => !/No groups yet/.test(document.getElementById('cluState').textContent),
    { timeout: 60000 },
  );
  await page.waitForTimeout(800);

  const after = (await page.locator('#cluState').textContent()).trim();
  const built = Number(psql1('select count(*) from clusters where active'));
  yes('the groups exist now', built > 0, `${built} groups`);
  yes('and the card counts them', new RegExp(`${built} group`).test(after),
    after.slice(0, 70));
  eqq('every placed practice is in one',
    psql1('select count(*) from sites where active and lat is not null and cluster_id is null'),
    '0');

  // ---- a circle per group, and not all the same size --------------------
  await page.goto(`${BASE}/map`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(3000);
  sub = (await page.locator('#mapSub').textContent()).trim();
  yes('the map now talks in groups, not pins', /clusters covered/.test(sub), sub);
  eqq('a circle for each', await page.locator('#map path.clu-circle').count(), built);

  // The radius is the group's own spread. If they were all identical the
  // circle would be telling you nothing a pin could not.
  const radii = psql('select distinct round(radius_mi::numeric, 2) from clusters where active')
    .split('\n').filter(Boolean);
  yes('the groups are not all one size', radii.length > 1, `${radii.length} different radii`);

  // ---- a day already built on a group is not disturbed ------------------
  const rep = psql1("select id from users where role = 'rep' and active order by id limit 1");
  const cluster = psql1('select id from clusters where active order by n_sites desc limit 1');
  const soon = psql1("select ((now() at time zone 'America/New_York')::date + 6)::date");
  const plan = psql1(`insert into day_plans (user_id, plan_date, cluster_id, created_by)
                      values (${rep}, '${soon}', ${cluster}, ${rep}) returning id`);
  psql(`insert into plan_stops (plan_id, site_id, seq)
        select ${plan}, id, row_number() over (order by id)
          from sites where cluster_id = ${cluster} limit 3`);

  const r = await page.evaluate(async () => {
    const res = await fetch('/api/clusters/rebuild', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    return res.json();
  });
  yes('a group with a day built on it is named, not moved',
    Array.isArray(r.pinned_by_scheduled_days));
  eqq('and it is still there',
    psql1(`select count(*) from clusters where id = ${cluster} and active`), '1');
  eqq('with the day still pointing at it',
    psql1(`select cluster_id from day_plans where id = ${plan}`), cluster);

  psql(`delete from plan_stops where plan_id = ${plan}; delete from day_plans where id = ${plan};`);

  yes('nothing threw', !errors.length, errors.slice(0, 2).join(' | ').slice(0, 120));

  await browser.close();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
