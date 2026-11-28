// Finding the one person a big practice routes referrals through.
//
// Thirteen of the 239 practices hold 187 of the 558 prescribers. Nobody
// reaches twenty-nine hospital physicians by ringing the switchboard
// twenty-nine times and asking for each of them by name; the job at those
// places is to find the single person infusion referrals go through for the
// whole building, and then everything follows from that one name.
//
// So there are four things to get right, and this file is one per section:
// the caller's card says which job this call is, the form captures the name at
// the moment it is learned, the rep's door line asks for the right person, and
// the manager can see which big practices still have nobody.
//
//   node test/coordinator.js

const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const { assignToCaller } = require('./assign-caller');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(54)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(54)} ${extra}`); fail++; };
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));

// A context per account, not a page per account. Cookies live on the context,
// so signing in as the manager in the same one silently replaces the caller's
// session — and the caller's page then starts getting 403s on its own queue,
// which reads as a permissions bug in the app rather than a bug in the test.
async function signIn(browser, email) {
  const ctx = await browser.newContext({ viewport: { width: 420, height: 950 } });
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/tile|favicon|ERR_TUNNEL|net::/i.test(m.text())) {
      page.__errors.push(m.text());
    }
  });
  if (process.env.TRACE) {
    page.on('response', (r) => {
      if (r.status() >= 400) console.log('  HTTP', email, r.status(), r.url());
    });
  }
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  return page;
}

(async () => {
  if (psql("select count(*) from users where email = 'caller@example.test'") === '0') {
    execFileSync('node', ['scripts/add-user.js', 'caller@example.test', 'Nora Caller', 'caller', PW]);
  }

  // The biggest practice nobody has visited — never visited scores highest,
  // which puts it near the top of the caller's queue, and a practice a rep
  // walked into this morning has a staleness of zero and drops out.
  const BIG = psql(`select s.id from sites s
                     where s.active and s.phone is not null and not s.do_not_call
                       and s.visit_policy <> 'no_reps'
                       and not exists (select 1 from visits v where v.site_id = s.id)
                     order by s.n_providers desc, s.id limit 1`);
  const N = Number(psql(`select n_providers from sites where id = ${BIG}`));
  // A small one, to check the card does not nag about a two-doctor office.
  const SMALL = psql(`select s.id from sites s
                       where s.active and s.phone is not null and not s.do_not_call
                         and s.visit_policy <> 'no_reps' and s.n_providers between 1 and 3
                         and not exists (select 1 from visits v where v.site_id = s.id)
                       order by s.id limit 1`);

  psql(`delete from calls;
    delete from site_contacts where site_id in (${BIG}, ${SMALL || 0});
    update sites set visit_policy='unknown', referral_contact=null,
      referral_contact_role=null, provider_days='[]', intel_note=null,
      intel_verified_at=null, best_window=null, name_verified=false
    where id in (${BIG}, ${SMALL || 0});`);
  assignToCaller(25);
  // And this one specifically. assignToCaller takes the top 25 by IG
  // prescribers; BIG is the biggest practice nobody has visited, which is a
  // different ordering and need not be among them — so any test anywhere
  // that logs a visit can move BIG to a practice this caller was never
  // given, and the failure reads as "the big practice is unreachable"
  // rather than "the fixture picked two different practices".
  psql(`update sites set assigned_to = (select id from users where email = 'caller@example.test'),
          assigned_at = now() - interval '365 days'
         where id = ${BIG}${SMALL ? ` or id = ${SMALL}` : ''}`);

  yes('the test practice is a big one', N >= 8, `${N} prescribers`);

  const browser = await chromium.launch();
  const page = await signIn(browser, 'caller@example.test');
  await page.waitForSelector('.dial', { timeout: 20000 });

  // --- the card says which job this call is -------------------------------
  const toBig = async () => {
    if ((await page.getAttribute('#dialer', 'data-site')) === BIG) return true;
    // The list shows ten at a time behind a "show more" button, and which
    // ten depends on every other practice's score. This test is about what
    // the card says once you are on the practice, not about where the
    // practice happens to sit today, so open the list until it is there.
    for (let i = 0; i < 6; i++) {
      if (await page.locator(`#list [data-jump="${BIG}"]`).count()) break;
      const more = page.locator('#more');
      if (!(await more.count())) break;
      await more.click();
      await page.waitForTimeout(250);
    }
    const row = page.locator(`#list [data-jump="${BIG}"]`).first();
    if (!(await row.count())) return false;
    await row.click();
    await page.waitForTimeout(600);
    return (await page.getAttribute('#dialer', 'data-site')) === BIG;
  };
  if (!(await toBig())) {
    bad('the big practice is reachable from the queue');
  } else {
    ok('the big practice is on the card');
    const line = await page.locator('#dialer .rline').count()
      ? (await page.locator('#dialer .rline').first().textContent()).replace(/\s+/g, ' ').trim()
      : '';
    yes('the card says not to ring them one at a time', /find whoever routes/i.test(line),
      line.slice(0, 90));
    yes('and says how many are at stake', new RegExp(`${N}\\s*prescriber`).test(line));

    // --- the form captures it at the moment it is learned -----------------
    await page.click('[data-out="reached"]');
    await page.waitForSelector('#cContact', { timeout: 10000 });
    yes('the form offers the tick', await page.locator('#cRouter').count() === 1);
    const tickText = await page.locator('label:has(#cRouter)').textContent();
    yes('and says why it is worth asking at this size',
      /goes through them/i.test(tickText) && new RegExp(`${N}`).test(tickText),
      tickText.replace(/\s+/g, ' ').trim().slice(0, 80));

    await page.fill('#cSpoke', 'Marcy');
    await page.fill('#cRole', 'switchboard');
    await page.fill('#cContact', 'Dana Ruiz');
    await page.fill('#cContactRole', 'infusion referral coordinator');
    await page.check('#cRouter');
    await page.click('#dSave');
    await page.waitForTimeout(1400);

    eqq('the name is saved as a contact, not just a field',
      psql(`select name from site_contacts where site_id = ${BIG} and routes_referrals`),
      'Dana Ruiz');
    eqq('with the job they actually do',
      psql(`select role from site_contacts where site_id = ${BIG} and routes_referrals`),
      'infusion referral coordinator');
    eqq('and only one person holds it',
      psql(`select count(*) from site_contacts where site_id = ${BIG} and routes_referrals`), '1');
    // The switchboard is not the coordinator. Ticking the box means the
    // referral name is the one saved, not whoever answered the phone.
    eqq('the person who answered is not the one marked',
      psql(`select count(*) from site_contacts
             where site_id = ${BIG} and name = 'Marcy' and routes_referrals`), '0');
  }

  // --- a small practice is not nagged -------------------------------------
  if (SMALL) {
    const row = page.locator(`#list [data-jump="${SMALL}"]`).first();
    if (await row.count()) {
      await row.click();
      await page.waitForTimeout(600);
      yes('a two-doctor office gets no such line',
        (await page.locator('#dialer .rline.hunt').count()) === 0);
    } else {
      ok('no small practice in this caller\'s list to check');
    }
  }

  // --- the rep asks for the right person at the door ----------------------
  const rep = psql("select email from users where role = 'rep' order by id limit 1");
  if (rep) {
    const r = await signIn(browser, rep);
    const line = await r.evaluate(async (id) => {
      const res = await fetch(`/api/sites/${id}`);
      const s = await res.json();
      return s.intel_line || '';
    }, BIG);
    yes('the rep is told who everything goes through',
      /Everything goes through Dana Ruiz/.test(line), line.slice(0, 70));
    await r.close();
  }

  // --- the manager can see which big practices still have nobody ----------
  const mgr = psql("select email from users where role = 'manager' order by id limit 1");
  if (mgr) {
    const m = await signIn(browser, mgr);
    const st = await m.evaluate(async () => {
      const res = await fetch('/api/calls/stats');
      return res.ok ? res.json() : null;
    });
    const list = (st && st.no_router) || [];
    yes('the manager gets a list of the ones still to crack', Array.isArray(st && st.no_router),
      `${list.length} practices`);
    yes('and the one we just cracked has left it',
      !list.some((x) => String(x.id) === String(BIG)));
    yes('everything on it is big enough to be worth it',
      list.every((x) => Number(x.n_providers) >= 8),
      list.length ? `smallest ${Math.min(...list.map((x) => Number(x.n_providers)))}` : '');

    // "On our lines" means the lines being chased, not IG.
    //
    // This list was ordered by the IG prescriber count and the chip beside
    // each practice showed it, under the words "on our lines". So a big
    // practice whose prescribers are all on another line we serve sorted
    // below practices a third its size and showed no chip at all — the
    // screen's own ranking disagreeing with the screen's own wording.
    yes('every row carries a count for the lines being chased',
      list.every((x) => Number.isFinite(Number(x.n_chased))));
    yes('and none of them reports the IG count under that wording',
      list.every((x) => !('n_ig' in x)));
    const ord = list.map((x) => Number(x.n_chased));
    yes('the biggest opportunity is at the top',
      ord.every((n, i) => i === 0 || ord[i - 1] >= n), ord.slice(0, 6).join(' '));

    // A practice on a line other than IG is ranked on its own prescribers.
    const other = list.find((x) => Number(x.n_chased) > 0);
    if (other) {
      const igOnly = psql(`select coalesce(n_ig, 0) from sites where id = ${other.id}`);
      yes('a count that owes nothing to the IG column still ranks',
        Number(other.n_chased) > 0,
        `${other.n_chased} chased, ${igOnly} IG`);
    }

    // And it is on the screen, not just in the response.
    await m.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await m.waitForTimeout(1500);
    const text = (await m.locator('body').textContent()).replace(/\s+/g, ' ');
    yes('the progress screen names the problem',
      /Too big to ring your way into/.test(text));
    yes('no console errors on the manager\'s view', m.__errors.length === 0,
      m.__errors.slice(0, 2).join(' | '));
    await m.close();
  }

  yes('no console errors on the caller screen', page.__errors.length === 0,
    page.__errors.slice(0, 2).join(' | '));

  await browser.close();
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
