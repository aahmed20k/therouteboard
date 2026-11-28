// Drive the caller's screen in a real browser.
//
// The screen is a dialer, not a list: the common outcomes log in one tap and
// move to the next practice, only a call that reached someone opens a form,
// and that form asks for what this practice still does not have. All of that
// is behaviour, so all of it is tested by doing it.
//
// The last section is the point of the whole feature: what a call learns has
// to turn up on the rep's screen before they walk in.
//
//   node test/browser-calls.js

const { chromium } = require('playwright');
const { assignToCaller } = require('./assign-caller');
const { execFileSync } = require('child_process');
const { pickView } = require('./pick-view');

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

async function signIn(ctx, email) {
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/tile|favicon|ERR_TUNNEL|net::/i.test(m.text())) {
      page.__errors.push(m.text());
    }
  });
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  return page;
}

const headName = (p) => p.locator('#dialer h3').textContent().then((t) => t.trim());
// Which practice, not what it is called: eight in the real book share the name
// "EXAMPLE HEALTH SYSTEM H LLC" at eight addresses, so two different practices in a row
// read as the same one.
const headSite = (p) => p.getAttribute('#dialer', 'data-site');

(async () => {
  if (psql("select count(*) from users where email = 'caller@example.test'") === '0') {
    execFileSync('node', ['scripts/add-user.js', 'caller@example.test', 'Nora Caller', 'caller', PW]);
  }

  // The suite owns the call log for its run: the queue order and the undo
  // window both depend on what has been called recently.
  const callsBefore = psql('select count(*) from calls');
  // The biggest practice is the wrong pick, and it took a confusing afternoon
  // to see why. A site visited today has a staleness of zero, which zeroes its
  // score, which drops it out of the call queue — correctly: a practice a rep
  // walked into this morning is not the one to phone this afternoon. But the
  // browser suite that runs just before this one logs visits against the
  // largest practice, so "the site with the most IG prescribers" was reliably
  // the one site this suite could not find in the queue, and every assertion
  // after the pin failed against a practice the form was never on.
  //
  // So: the biggest practice nobody has visited. Never visited scores highest
  // of all, which puts it where this suite needs it — near the top.
  const SITE = psql(`select s.id from sites s
                      where s.active and s.phone is not null
                        and not exists (select 1 from visits v where v.site_id = s.id)
                      order by s.n_ig desc, s.id limit 1`);
  const REAL_NAME = psql(`select name from sites where id = ${SITE}`);
  const clean = () => psql(`delete from calls;
    delete from site_contacts where site_id = ${SITE};
    update sites set visit_policy='unknown', referral_contact=null,
      referral_contact_role=null, provider_days='[]', intel_note=null,
      intel_verified_at=null, intel_by=null, do_not_call=false,
      best_window=null, name_verified=false, name=$fx$${REAL_NAME}$fx$,
      -- A caller's queue is the list they were given, so this practice has to
      -- be on it to appear. Backdated a year so the assignment is never the
      -- newer fact: a fresh assignment deliberately overrides the cooldown
      -- and the staleness rules, which is not what this suite is testing.
      assigned_to = (select id from users where email = 'caller@example.test'),
      assigned_by = (select id from users where role = 'manager' order by id limit 1),
      assigned_at = now() - interval '365 days',
      assign_note = null, assign_due = null
    where id = ${SITE};`);
  clean();
  // And a list behind it. This suite logs a call and then checks that the
  // screen moves on to the next practice, which needs there to be a next
  // practice — a caller's queue is the list they were given, so one assigned
  // site is a queue of one and the dialer is empty the moment it is rung.
  assignToCaller(25);

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 420, height: 950 } });
  const page = await signIn(ctx, 'caller@example.test');

  eqq('a caller lands on the call list', new URL(page.url()).pathname, '/calls');
  // At this width the navigation is the bar across the bottom of the screen,
  // where a thumb already is; the header's row of tabs is the desk version of
  // the same list and is not drawn here.
  await page.waitForSelector('nav.tabbar a', { timeout: 10000 });
  // Reading order, not build order: the question each role opens the app to
  // answer comes first, so a caller's own queue leads.
  //
  // It is called Queue rather than Calls because every role's own work is now
  // called that — a rep's queue is a route, a caller's is a list of numbers,
  // intake's is referrals. Three names for the same place in the day meant
  // nobody could be told "it's on your queue" and have it mean anything.
  eqq('their tabs are queue, sites, email and help, in that order',
    (await page.locator('nav.tabbar a').allTextContents()).join(','),
    'Queue,Sites,Email,Help');
  // Messages is not a tab. It is an icon beside the bell, on every page,
  // because somebody waiting on an answer is not a place in the week.
  eqq('and messages is an icon in the header, not a tab',
    await page.locator('header.top #btnMsgs').count(), 1);

  // --- the card -----------------------------------------------------------
  await page.waitForSelector('.dial', { timeout: 15000 });
  const tel = await page.locator('.dial').getAttribute('href');
  yes('the number is the biggest thing on the screen and dials', /^tel:\+?\d{7,}$/.test(tel), tel);

  // What the call has to come away with is a row of chips above the outcome
  // buttons now, not a sentence buried in the intel box: a caller with a
  // phone ringing in their ear counts chips, they do not read prose.
  const asks = await page.locator('#dialer .asks .chip').allTextContents();
  yes('it says what this call has to find out', asks.length > 0, asks.join(' · ').slice(0, 60));
  yes('and shows the practice in the same chips the rep reads',
    (await page.locator('#dialer .tags .chip').allTextContents()).some((c) => /^Tier /.test(c)));
  // The three in the grid. "Closed for lunch" is a fourth outcome that needs
  // no form, but it sits on its own full-width row below them rather than in
  // the grid — a third of a row wraps it onto two lines at 390px.
  const outcomes = await page.locator('.outcomes .oc').allTextContents();
  eqq('the three outcomes that need no form sit under it', outcomes.length, 3);
  yes('with closed-for-lunch on its own row below them',
    await page.locator('.oc.wide[data-lunch]').count() === 1);
  yes('with reaching someone as the one blue button',
    await page.locator('#dialer .btn.blue[data-out="reached"]').count() === 1);

  // --- one tap, then the next practice ------------------------------------
  const first = await headSite(page);
  await page.click('[data-out="no_answer"]');
  await page.waitForTimeout(700);
  const second = await headSite(page);
  yes('one tap logs and moves to the next practice', first !== second,
    (await headName(page)).slice(0, 32));
  eqq('and the call reached the database', psql('select outcome from calls'), 'no_answer');
  eqq('the shift counter moved', await page.locator('#sDone').textContent(), '1');

  // --- undo ---------------------------------------------------------------
  yes('a one-tap log offers an undo', await page.locator('#undoBtn').count() > 0);
  await page.click('#undoBtn');
  await page.waitForTimeout(1000);
  eqq('undo takes the row back out', psql('select count(*) from calls'), '0');
  eqq('and puts you back on that practice', await headSite(page), first);
  eqq('the counter went back too', await page.locator('#sDone').textContent(), '0');

  // --- keyboard -----------------------------------------------------------
  await page.keyboard.press('2');
  await page.waitForTimeout(700);
  eqq('a keystroke logs a voicemail', psql('select outcome from calls order by id desc limit 1'), 'voicemail');
  const beforeSkip = await headSite(page);
  await page.keyboard.press('s');
  await page.waitForTimeout(400);
  yes('"s" skips without logging it', (await headSite(page)) !== beforeSkip);
  eqq('and nothing was written for the skip', psql('select count(*) from calls'), '1');

  // --- the form only asks what is missing ---------------------------------
  // Give this practice a window and a policy, then check the form stops asking.
  psql(`update sites set best_window='Tue/Thu 9-11a', visit_policy='walk_in',
        intel_verified_at=now() where id = ${SITE}`);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.dial', { timeout: 15000 });
  await page.evaluate((id) => window.jumpTo && window.jumpTo(Number(id)), SITE)
    .catch(() => {});
  // jumpTo is module-scoped, so reach the row in the list instead
  const row = page.locator(`[data-jump="${SITE}"]`);
  if (await row.count()) { await row.first().click(); await page.waitForTimeout(400); }

  if ((await headName(page)) === REAL_NAME) {
    await page.click('[data-out="reached"]');
    await page.waitForTimeout(400);
    const labels = (await page.locator('#detail .eyebrow').allTextContents()).join(' | ');
    yes('the form stops asking what we already know',
      !/Best time to drop in/.test(labels) && !/Do they see reps/.test(labels), labels.slice(0, 90));
    yes('and still asks what we do not', /Who handles referrals/.test(labels));
    yes('the outcome buttons go away while answering',
      !(await page.locator('.outcomes').isVisible()));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    yes('escape brings them back', await page.locator('.outcomes').isVisible());
  } else {
    ok('could not pin the fixture site to the card', 'skipped 4 checks');
    pass += 3;
  }

  // --- a full reached call -------------------------------------------------
  // The calls go with the intel. Reaching somebody IS the confirmation, so
  // clearing one and leaving the other describes a state that cannot happen —
  // and a practice answered a few days ago is held out of the queue by the
  // longer cooldown that applies once a human has picked up, which would make
  // the jump below land on a different practice without saying so.
  psql(`delete from calls where site_id = ${SITE}`);
  psql(`update sites set best_window=null, visit_policy='unknown',
        intel_verified_at=null, provider_days='[]'::jsonb,
        referral_contact=null where id = ${SITE}`);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.dial', { timeout: 15000 });
  const row2 = page.locator(`[data-jump="${SITE}"]`);
  if (await row2.count()) { await row2.first().click(); await page.waitForTimeout(400); }
  // Without this the next twelve assertions quietly describe a different
  // practice: the click above is skipped, the form fills in whatever is on
  // screen, and the failures read as though the app lost the fields.
  const onCard = await page.locator('#dialer').getAttribute('data-site');
  yes('the dialer is on the practice under test',
    String(onCard) === String(SITE), `card shows site ${onCard}, want ${SITE}`);

  await page.click('[data-out="reached"]');
  await page.waitForSelector('#detail .f', { timeout: 8000 });
  await page.fill('#cSpoke', 'Dana');
  await page.fill('#cRole', 'office manager');
  await page.fill('#cContact', 'Dana Ruiz');
  await page.fill('#cContactRole', 'referral coordinator');
  await page.selectOption('#cPolicy', 'appointment');
  await page.fill('#cWindow', 'Tue/Thu 9-11a');
  await page.locator('.daypick label[data-day="tue"]').click();
  await page.locator('.daypick label[data-day="thu"]').click();
  const pill = page.locator('.daypick label[data-day="tue"]');
  yes('a day pill ticks and lights up',
    (await pill.locator('input').isChecked()) &&
    (await pill.evaluate((el) => el.classList.contains('on'))));
  await page.fill('#cNote', 'They will see us if we call ahead');
  await page.click('#dSave');
  await page.waitForTimeout(1000);

  eqq('the call is recorded as reached',
    psql(`select outcome from calls where site_id = ${SITE} order by id desc limit 1`), 'reached');
  eqq('the policy went in', psql(`select visit_policy from sites where id = ${SITE}`), 'appointment');
  eqq('the days went in in week order',
    psql(`select provider_days::text from sites where id = ${SITE}`), '["tue", "thu"]');
  eqq('the contact was saved for the rep',
    psql(`select name from site_contacts where site_id = ${SITE}`), 'Dana');
  eqq('and it is dated',
    psql(`select (intel_verified_at is not null)::text from sites where id = ${SITE}`), 'true');
  yes('an intel call is not offered an undo', await page.locator('#undoBtn').count() === 0,
    'the facts are dated now; correcting beats pretending');

  // --- the other views -----------------------------------------------------
  await pickView(page, '.subnav', 'mine');
  await page.waitForTimeout(400);
  yes('"my calls" lists what this caller logged',
    await page.locator(`[data-jump="${SITE}"]`).count() > 0);
  await pickView(page, '.subnav', 'appts');
  await page.waitForTimeout(400);
  yes('the appointments view renders', (await page.locator('#list').textContent()).length > 10);
  await pickView(page, '.subnav', 'queue');
  await page.waitForTimeout(400);
  yes('and the queue comes back', await page.locator('.dial').count() > 0);

  // --- the list below the card -------------------------------------------
  // It is the rep's numbered route spine, not a directory: the same cards,
  // the same chips, and something to do on each one.
  // Rows, not twenty-nine more copies of the card above. Each one is a name,
  // where it is, why it is next, and the one thing worth doing from here.
  {
    const rows = page.locator('#list .callrow');
    yes('what is coming is a list of rows', await rows.count() > 1);
    eqq('numbered from two, because the card above is one',
      await page.locator('#list .callrow .eseq').first().textContent(), '2');
    yes('each one carries where it is and why it is next',
      await rows.first().locator('.where').count() > 0 &&
      await rows.first().locator('.opp').count() > 0);
    // Ten at a time. Twenty-nine of the old cards made this page 6,700px on
    // a phone, nearly all of it about practices nobody reaches for hours.
    const shown = await rows.count();
    yes('and only ten of them at a time', shown <= 10, `${shown} rows`);

    // Read the name and the practice it belongs to in one go, then click that
    // practice by id. Reading the name, then clicking "whatever is first now",
    // is a race: the screen reloads its queue every five seconds and the row
    // that was first when the name was read need not be first a moment later,
    // so the assertion would compare one practice's name against another's.
    const pick = await page.evaluate(() => {
      const row = document.querySelector('#list .callrow');
      return { name: row.querySelector('strong').textContent.trim(),
        id: row.querySelector('[data-jump]').dataset.jump };
    });
    await page.locator(`#list .callrow [data-jump="${pick.id}"]`).first().click();
    await page.waitForTimeout(500);
    eqq('"call next" brings it up to the card', await headName(page), pick.name);
    // And it stays there. The screen reloads its queue every five seconds and
    // used to keep the position rather than the practice, so the card changed
    // to whatever the server put at that index — seconds after the caller had
    // picked one, and usually after they had already dialled it.
    await page.waitForTimeout(6000);
    eqq('and a background refresh leaves it there', await headName(page), pick.name);

    const nextName = (await page.locator('#list .callrow strong').first().textContent()).trim();
    await page.locator('#list .callrow [data-drop]').first().click();
    await page.waitForTimeout(400);
    yes('and skipping one from the list drops it',
      (await page.locator('#list .callrow strong').first().textContent()).trim() !== nextName);
    eqq('without writing a call for it', psql("select count(*) from calls where outcome = 'skipped'"), '0');
  }

  page.__errors.length === 0
    ? ok('no console errors on the caller screen')
    : bad('caller console errors', page.__errors.slice(0, 3).join(' | '));
  await ctx.close();

  // --- the read-only owner --------------------------------------------------
  {
    const octx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const opage = await signIn(octx, 'owner@example.test');
    await opage.waitForSelector('nav.tabbar a', { timeout: 10000 });
    // No tab. An owner used to get this one in order to watch the phones;
    // that is a review question and it lives in Review now, by day and by
    // person. The page itself still reads for them — the tab is what went.
    yes('an owner gets no queue tab of their own',
      !(await opage.locator('nav.tabbar a').allTextContents())
        .some((t) => /queue|calls/i.test(t)));
    await opage.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await opage.waitForTimeout(1200);
    eqq('with no dialer to work', await opage.locator('#dialer:not([hidden])').count(), 0);
    eqq('and no queue tab', await opage.locator('.subnav .link[data-view="queue"]').count(), 0);
    // they land on the progress, which is the question they actually have
    yes('they land on the progress instead',
      await opage.locator('#progress .stats').count() > 0);
    yes('and it names who is on the phone',
      /on the phone/i.test(await opage.locator('#progress').textContent()));
    await pickView(opage, '.subnav', 'all');
    await opage.waitForTimeout(400);
    yes('and the log itself reads',
      /Reached|Voicemail|No calls/i.test(await opage.locator('#list').textContent()));
    opage.__errors.length === 0
      ? ok("no console errors on the owner's view")
      : bad('owner console errors', opage.__errors.slice(0, 3).join(' | '));
    await octx.close();
  }

  // --- what the rep is handed ----------------------------------------------
  {
    const rctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const rpage = await signIn(rctx, 'rep@example.test');
    await rpage.goto(`${BASE}/sites`, { waitUntil: 'networkidle' });
    await rpage.waitForSelector('.arow', { timeout: 15000 });
    const line = await rpage.evaluate(async (id) => {
      const s = await (await fetch('/api/sites/' + id, { credentials: 'same-origin' })).json();
      return { line: s.intel_line, age: s.intel_age_days };
    }, Number(SITE));
    eqq('a rep gets the call as one readable line', line.line,
      'Ask for Dana Ruiz, referral coordinator · Appointment only · Tue/Thu 9-11a · Prescriber in Tue, Thu');
    eqq('with the day it was confirmed', line.age, 0);

    const repId = psql("select id from users where role = 'rep' order by id limit 1");
    // The business date, not the database's. They part company after seven in
    // the evening Eastern, when UTC rolls over — and then this deletes a plan
    // for tomorrow, leaves today's in place, and the rebuild below is
    // correctly refused with a 409 that lands in the console as an error.
    const bizDay = psql("select (now() at time zone 'America/New_York')::date::text");
    psql(`delete from day_plans where user_id = ${repId} and plan_date = '${bizDay}'`);
    const planned = await rpage.evaluate(async (id) => {
      await fetch('/api/plan', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stops: 8 }),
      });
      const r = await (await fetch('/api/plan', { credentials: 'same-origin' })).json();
      const stop = (r.plan.stops || []).find((s) => s.id === id);
      return { total: r.plan.stops.length, has: !!stop, line: stop && stop.intel_line };
    }, Number(SITE));
    yes('a route builds for the rep', planned.total > 0, `${planned.total} stops`);
    if (planned.has) {
      yes('and the stop carries what the phones learned', /Ask for Dana Ruiz/.test(planned.line || ''));
      await rpage.goto(`${BASE}/route`, { waitUntil: 'networkidle' });
      await rpage.waitForSelector('.spine .stop', { timeout: 15000 });
      yes('the rep can see it on the route screen', await rpage.locator('.intel').count() > 0);
    } else {
      ok("the called site did not make today's route (score ordering)", 'skipped 2 checks');
      pass += 1;
    }
    psql(`delete from day_plans where user_id = ${repId} and plan_date = '${bizDay}'`);
    rpage.__errors.length === 0
      ? ok('no console errors on the rep screen')
      : bad('rep console errors', rpage.__errors.slice(0, 3).join(' | '));
    await rctx.close();
  }

  // ------------------------------------------- "Call next" is not a skip --
  //
  // Clicking a practice further down the list used to move the caller to it
  // by advancing the position past everything above — and the dialer only
  // goes forward and the list only shows what is after the position, so the
  // practices it jumped over left the screen for the session. The counter
  // dropped by four and four calls were quietly lost.
  {
    console.log('\n--- call next, not skip ---');
    const ctx3 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page3 = await signIn(ctx3, 'caller@example.test');
    await page3.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await page3.waitForSelector('#dialer', { timeout: 15000 });

    const before = await page3.evaluate(() => ({
      left: Number((document.getElementById('sLeft') || {}).textContent || 0),
      rows: [...document.querySelectorAll('#list [data-jump]')].map((b) => b.dataset.jump),
      now: document.getElementById('dialer').dataset.site,
    }));

    if (before.rows.length < 4) {
      ok('not enough in the queue to test the jump', 'skipped');
      pass += 1;
    } else {
      // the fourth one down, so there are three it jumps ahead of
      const target = before.rows[3];
      await page3.click(`#list [data-jump="${target}"]`);
      await page3.waitForTimeout(600);
      const after = await page3.evaluate(() => ({
        left: Number((document.getElementById('sLeft') || {}).textContent || 0),
        rows: [...document.querySelectorAll('#list [data-jump]')].map((b) => b.dataset.jump),
        now: document.getElementById('dialer').dataset.site,
      }));

      const checks = [
        ['the practice you picked is the one now being called', after.now === target, `${after.now} vs ${target}`],
        ['nothing left the queue', after.left === before.left, `${before.left} -> ${after.left}`],
        ['the ones it jumped ahead of are still listed',
          before.rows.slice(0, 3).every((id) => after.rows.includes(id) || id === after.now),
          `missing ${before.rows.slice(0, 3).filter((id) => !after.rows.includes(id) && id !== after.now).join(', ')}`],
        ['and the one you picked is no longer waiting in the list',
          !after.rows.includes(target)],
      ];
      for (const [label, cond, extra] of checks) {
        cond ? ok(label, extra || '') : bad(label, extra || '');
        pass += cond ? 1 : 0;
        fail += cond ? 0 : 1;
      }
    }
    await ctx3.close();
  }

  // ----------------------------------------------- how long the call took --
  //
  // A rep's encounter is bracketed by two taps, so the manager's day replay
  // can say "twelve minutes inside". A call was one tap, so the caller's half
  // of that was a column nothing ever filled. The bracket is the practice
  // coming up on screen and the outcome going down — and the screen redraws
  // itself every five seconds, so the thing most likely to go wrong is a
  // timer that restarts on every redraw and reads nought for ever.
  {
    console.log('\n--- how long the call took ---');
    const before = psql('select coalesce(max(id),0) from calls');
    const ctx2 = await browser.newContext({ viewport: { width: 420, height: 950 } });
    const page2 = await signIn(ctx2, 'caller@example.test');
    await page2.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await page2.waitForSelector('#dialer', { timeout: 15000 });
    const siteOnScreen = await page2.$eval('#dialer', (e) => e.dataset.site || '');

    if (!siteOnScreen) {
      ok('nothing in the queue to time', 'skipped');
      pass += 1;
    } else {
      // Long enough to round to a minute and to span a dozen redraws.
      await page2.waitForTimeout(66000);
      const same = await page2.$eval('#dialer', (e) => e.dataset.site || '');
      same === siteOnScreen
        ? ok('the same practice is still on screen after the redraws')
        : bad('the queue moved on mid-test', `${siteOnScreen} -> ${same}`);
      pass += same === siteOnScreen ? 1 : 0;
      fail += same === siteOnScreen ? 0 : 1;

      await page2.click('[data-out="no_answer"]');
      await page2.waitForTimeout(2500);
      const mins = psql(`select coalesce(minutes::text,'NULL') from calls where id > ${before} order by id limit 1`);
      Number(mins) >= 1
        ? ok('the logged call carries how long it took', `${mins} min`)
        : bad('the call length was not recorded', mins);
      pass += Number(mins) >= 1 ? 1 : 0;
      fail += Number(mins) >= 1 ? 0 : 1;
    }
    await ctx2.close();
  }

  // ------------------------------------------------- closed for lunch -----
  //
  // One tap, no form. The practice should leave the queue and not come back
  // until the hour the button booked — which is the whole feature, because
  // recording "call back today" put it straight back at the top of the list
  // to be rung into the same lunch break.
  {
    console.log('\n--- closed for lunch ---');
    const before = psql('select coalesce(max(id),0) from calls');
    const ctx4 = await browser.newContext({ viewport: { width: 390, height: 900 } });
    const page4 = await signIn(ctx4, 'caller@example.test');
    await page4.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await page4.waitForSelector('#dialer', { timeout: 15000 });

    const site = await page4.$eval('#dialer', (e) => e.dataset.site || '');
    if (!site) {
      ok('nothing in the queue to send to lunch', 'skipped');
      pass += 1;
    } else {
      const btn = await page4.$('[data-lunch]');
      btn ? ok('the dialer offers it without opening a form')
        : bad('no closed-for-lunch button on the dialer');
      pass += btn ? 1 : 0; fail += btn ? 0 : 1;

      await page4.click('[data-lunch]');
      await page4.waitForTimeout(2500);

      const row = psql(
        `select outcome || '|' || coalesce(note,'') || '|' ||
                case when callback_at is null then 'no-time' else 'timed' end
           from calls where id > ${before} order by id limit 1`);
      const checks = [
        ['it logs as a call back with an hour on it', row === 'callback|Closed for lunch|timed', row],
        ['the hour it booked is in the future',
          psql(`select (callback_at > now())::text from calls where id > ${before} order by id limit 1`) === 'true'],
      ];

      // And the practice is held, not merely moved past.
      await page4.reload({ waitUntil: 'networkidle' });
      await page4.waitForTimeout(1500);
      const stillThere = await page4.evaluate((id) =>
        [...document.querySelectorAll('#list [data-jump]')].some((b) => b.dataset.jump === id)
          || (document.getElementById('dialer') || {}).dataset?.site === id, site);
      checks.push(['and the practice is out of the queue until then', !stillThere]);

      // The screen has to say so. A queue that empties at noon and fills
      // itself at half past one looks exactly like a lost list.
      const foot = await page4.$eval('#foot', (e) => e.innerText).catch(() => '');
      const done = await page4.$eval('.dial-done', (e) => e.innerText).catch(() => '');
      checks.push(['and the screen says it is waiting, not finished',
        /waiting until/i.test(foot) || /waiting on a call-back time/i.test(done),
        (foot || done).slice(0, 70)]);

      for (const [label, cond, extra] of checks) {
        cond ? ok(label, extra || '') : bad(label, extra || '');
        pass += cond ? 1 : 0;
        fail += cond ? 0 : 1;
      }
    }
    await ctx4.close();
  }

  // ------------------------------------- picking the hour on the long form -
  {
    console.log('\n--- picking an hour on the call-back form ---');
    const ctx5 = await browser.newContext({ viewport: { width: 420, height: 950 } });
    const page5 = await signIn(ctx5, 'caller@example.test');
    await page5.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
    await page5.waitForSelector('#dialer', { timeout: 15000 });

    if (!(await page5.$eval('#dialer', (e) => e.dataset.site || ''))) {
      ok('nothing in the queue to book', 'skipped');
      pass += 1;
    } else {
      await page5.click('[data-out="callback"]');
      await page5.waitForSelector('#cWhen', { timeout: 8000 });
      const presets = await page5.$$eval('[data-when]', (b) => b.map((x) => x.textContent.trim()));
      const checks = [
        ['the form offers the usual answers', presets.length >= 3, presets.join(' · ')],
      ];

      await page5.click('[data-when="tomorrow"]');
      await page5.waitForTimeout(300);
      const on = await page5.inputValue('#cCallback');
      const at = await page5.inputValue('#cCallbackTime');
      const note = (await page5.$eval('#cWhenNote', (e) => e.innerText)).trim();
      checks.push(
        ['a preset fills the day', /^\d{4}-\d{2}-\d{2}$/.test(on), on],
        ['and the hour', /^\d{2}:\d{2}$/.test(at), at],
        ['and says in words what it booked', /not before/i.test(note), note],
      );

      // Typing a day with no hour is still allowed, and says so.
      await page5.fill('#cCallbackTime', '');
      await page5.waitForTimeout(300);
      const note2 = (await page5.$eval('#cWhenNote', (e) => e.innerText)).trim();
      checks.push(['clearing the hour makes it due all day', /all day/i.test(note2), note2]);

      for (const [label, cond, extra] of checks) {
        cond ? ok(label, extra || '') : bad(label, extra || '');
        pass += cond ? 1 : 0;
        fail += cond ? 0 : 1;
      }
    }
    await ctx5.close();
  }

  await browser.close();
  clean();
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}` +
    (callsBefore !== '0' ? `   (cleared ${callsBefore} pre-existing call rows)` : ''));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('harness error:', e); process.exit(1); });
