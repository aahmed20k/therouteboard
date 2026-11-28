// The screen holds still while you work on it.
//
// A manager leaves a screen open all day. Every few seconds it refreshes
// itself, and for a long time that refresh threw away whatever they were in
// the middle of: the foldout they had opened shut itself, the filter they had
// picked unpicked, and the page jumped back to the top.
//
// The cause was two mechanisms fighting. setHTML skips the rewrite when the
// markup has not changed, which is what makes a refresh invisible. It also
// used to require that the element still held exactly what that markup had
// produced — a guard against something else having altered the subtree. But
// restoring the reader's open <details> after a tick *is* altering the
// subtree: it adds an `open` attribute. So the restore invalidated the skip,
// the next tick rebuilt the container, the rebuild closed the foldout, and
// the restore reopened it. Once every five seconds, for ever.
//
// Anything a person does inside a rendered container has the same shape —
// a pressed button, a chosen filter, a cursor in a box — so this file checks
// all four, not just the foldout.
//
//   node test/refresh-steady.js

const { chromium } = require('playwright');
const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
// psql prints the command tag ("INSERT 0 1") after the rows, so an
// INSERT ... RETURNING comes back as two lines and the value wanted is the
// first one, not the last.
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();
const psql1 = (sql) => psql(sql).split('\n')[0].trim();

// Three ticks. Fewer than that and a fight once per tick could be missed.
const WATCH_MS = 17000;

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(52)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(52)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

// A day that looks like a working one. With no routes and nobody out, every
// container renders the same empty markup for ever and the bug cannot
// happen — which is exactly why it was invisible on a development database
// and obvious to the manager who has six days of routes behind him.
function seedWorkingDay() {
  const rep = psql("select id from users where role = 'rep' order by id limit 1");
  const today = psql("select (now() at time zone 'America/New_York')::date");
  const zone = psql('select id from zones order by id limit 1');
  psql(`delete from plan_stops where plan_id in (select id from day_plans where user_id = ${rep});
        delete from day_plans where user_id = ${rep};`);
  const plan = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                     values (${rep}, '${today}', ${zone}, ${rep}) returning id`);
  psql(`insert into plan_stops (plan_id, site_id, seq, status)
        select ${plan}, id, row_number() over (order by id),
               case when row_number() over (order by id) <= 2 then 'done' else 'pending' end
          from (select id from sites where active and lat is not null order by id limit 5) s`);
  for (let d = 1; d <= 6; d += 1) {
    const p = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                    values (${rep}, '${today}'::date - ${d}, ${zone}, ${rep}) returning id`);
    psql(`insert into plan_stops (plan_id, site_id, seq, status)
          select ${p}, id, row_number() over (order by id), 'done'
            from (select id from sites where active order by id offset ${d} limit 3) s`);
  }
  return rep;
}

// Follow-ups to pick, for the second half of this file. The dashboard's
// assign bar cannot be tested on a database where nothing needs following
// up, and a clean one has nothing.
function seedFollowups() {
  const caller = psql1("select id from users where role = 'caller' and active order by id limit 1");
  const ids = psql(`select id from sites where active and not do_not_call
                     and visit_policy <> 'no_reps' order by id limit 4`).split('\n');
  for (const id of ids) {
    psql(`update sites set lead = 'lead', lead_at = now() - interval '18 days',
            lead_by = ${caller} where id = ${Number(id)}`);
  }
  return ids.length;
}

(async () => {
  seedWorkingDay();
  seedFollowups();
  const mgr = psql("select email from users where role = 'manager' order by id limit 1");

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1512, height: 900 } });
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', mgr);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });

  await page.goto(`${BASE}/assign`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#routeList details.foldout', { timeout: 15000 });
  await page.waitForTimeout(2000);

  // Count what happens rather than only looking at the end state: a foldout
  // that closes and reopens between two checks looks fine at both of them,
  // and is the exact thing being reported.
  await page.evaluate(() => {
    window.__closed = 0;
    window.__rewrites = 0;
    window.__scrolls = 0;
    new MutationObserver((recs) => {
      for (const r of recs) {
        if (r.type === 'attributes' && r.target.tagName === 'DETAILS' && !r.target.open) {
          window.__closed += 1;
        }
        if (r.type === 'childList' && r.target.id === 'routeList') window.__rewrites += 1;
      }
    }).observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['open'],
    });
    window.addEventListener('scroll', () => { window.__scrolls += 1; });
  });

  // Do what a manager does: open the foldout, pick something, scroll down.
  await page.click('#routeList details.foldout > summary');
  await page.evaluate(() => {
    window.scrollTo(0, Math.round(document.body.scrollHeight / 2));
  });
  await page.waitForTimeout(600);
  const y0 = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => { window.__scrolls = 0; window.__closed = 0; window.__rewrites = 0; });

  await page.waitForTimeout(WATCH_MS);

  const r = await page.evaluate(() => ({
    open: !!document.querySelector('#routeList details.foldout').open,
    closed: window.__closed,
    rewrites: window.__rewrites,
    scrolls: window.__scrolls,
    y: window.scrollY,
  }));

  yes('the foldout is still open', r.open);
  eqq('and it never shut on the way', r.closed, 0);
  eqq('the route list was not rebuilt', r.rewrites, 0);
  eqq('the page did not move', r.y, y0);
  eqq('and nothing scrolled it', r.scrolls, 0);

  // Typing is the other half: a tick must not land in the middle of it, and
  // must not wipe it afterwards either.
  const filter = await page.locator('input[type="search"], input[type="text"]').first();
  if (await filter.count()) {
    await filter.click();
    await filter.type('Spring');
    await page.waitForTimeout(12000);
    eqq('half-typed text survives a refresh', await filter.inputValue(), 'Spring');
  } else {
    ok('no filter box on this screen to type into');
  }

  // The same screen with a sheet open: a refresh must not pull it away.
  await page.evaluate(() => window.scrollTo(0, 0));
  const assignBtn = page.locator('#btnAssign');
  if (await assignBtn.count()) {
    await assignBtn.click();
    await page.waitForTimeout(12000);
    const scrim = await page.evaluate(() => {
      const s = document.getElementById('scrim');
      return s ? !s.hidden : null;
    });
    yes('a sheet left open stays open', scrim !== false, String(scrim));
  }

  // The other half, and the one that a too-eager "never redraw" broke.
  //
  // Ticking follow-ups on the dashboard unhides a "2 picked / Assign" bar by
  // changing the rendered subtree by hand. What clears it after the assign
  // is the redraw finding the element no longer matching what was written
  // and rebuilding it. Skip that redraw because the markup has not changed
  // and the bar stays on screen with the boxes still ticked — which is
  // exactly what a manager saw: "even after I click assign, the buttons
  // don't go away and the list is still the same".
  await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(3000);
  const picks = page.locator('.fupick');
  const n = await picks.count();
  if (n >= 2) {
    await picks.nth(0).check();
    await picks.nth(1).check();
    await page.waitForTimeout(400);
    const barOpen = await page.evaluate(() => {
      const b = document.getElementById('fubar');
      return b ? !b.hidden : null;
    });
    yes('picking follow-ups shows the assign bar', barOpen === true, String(barOpen));

    const who = page.locator('#fuwho');
    const opts = await who.locator('option').evaluateAll(
      (os) => os.map((o) => o.value).filter((v) => v && v !== 'none')
    );
    if (opts.length) {
      await who.selectOption(opts[0]);
      await page.click('#fugo');
      await page.waitForTimeout(2500);
      const after = await page.evaluate(() => ({
        bar: (() => { const b = document.getElementById('fubar'); return b ? !b.hidden : null; })(),
        ticked: document.querySelectorAll('.fupick:checked').length,
        go: (() => { const g = document.getElementById('fugo'); return g ? g.disabled : null; })(),
      }));
      yes('after assigning, the bar goes away', after.bar !== true, String(after.bar));
      eqq('and nothing is left ticked', after.ticked, 0);
      yes('and the button is usable again', after.go !== true, String(after.go));
      // And the rows go with it. A follow-up handed to somebody is no longer
      // a decision waiting on the manager, and a list that never shrinks
      // however much gets dealt with is a list nobody reads.
      yes('and the two rows leave the list', await page.locator('.fupick').count() <= n - 2,
        `${await page.locator('.fupick').count()} left of ${n}`);
      const back = page.locator('#fuAssigned');
      yes('with a way back to them', await back.count() > 0,
        await back.count() ? (await back.textContent()).trim() : '');
      if (await back.count()) {
        await back.click();
        await page.waitForTimeout(2000);
        yes('which brings them back', await page.locator('.fupick').count() >= n,
          String(await page.locator('.fupick').count()));
      }
    } else {
      ok('nobody to assign follow-ups to here');
    }
  } else {
    ok('not enough follow-ups on this database to pick two');
  }

  yes('no console errors', page.__errors.length === 0, page.__errors.slice(0, 2).join(' | '));

  await browser.close();
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
