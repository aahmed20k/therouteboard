// Somebody rings us back about a voicemail we left.
//
// This is the one call that does not come off the queue, and that is the whole
// difficulty: the practice on the line may have been called this morning, may
// be on somebody else's list, may have nothing left to ask. The queue would
// not offer any of those today, and none of it matters while they are on the
// phone.
//
// The first version of this screen built its own thin little object for the
// practice instead of asking the server for the real one, and the log form —
// which decides what to ask from that object — ended up asking nothing at
// all. So the assertion that matters most here is an unglamorous one: the
// form still asks what we do not know.
//
//   node test/ringback.js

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
  const CALLER = psql("select id from users where email = 'caller@example.test'");

  // Two practices. One is on the caller's list; the other deliberately is not,
  // because a practice ringing back off somebody else's list is the case that
  // used to be impossible to log.
  const rows = psql(`select id from sites
                      where active and phone is not null and not do_not_call
                        and visit_policy <> 'no_reps'
                      order by n_ig desc, id limit 2`).split('\n');
  const MINE = rows[0];
  const THEIRS = rows[1];
  const PHONE = psql(`select regexp_replace(phone,'[^0-9]','','g') from sites where id = ${MINE}`);
  const NAME = psql(`select name from sites where id = ${MINE}`);

  psql(`delete from calls;
    delete from site_contacts where site_id in (${MINE}, ${THEIRS});
    update sites set visit_policy='unknown', referral_contact=null,
      referral_contact_role=null, provider_days='[]', intel_note=null,
      intel_verified_at=null, best_window=null, name_verified=false
    where id in (${MINE}, ${THEIRS});`);
  assignToCaller(25);
  // Off the caller's list on purpose.
  psql(`update sites set assigned_to = null where id = ${THEIRS}`);

  // We rang this morning and left a message. That is what they are ringing
  // back about, and it is also what makes the practice invisible to the
  // queue for the rest of the day.
  psql(`insert into calls (site_id, user_id, outcome, note, called_at, direction)
        values (${MINE}, ${CALLER}, 'voicemail', 'left a message for the referral desk',
                -- Minutes, not hours. Three hours before a run that starts
                -- late in the evening is yesterday in business time, and the
                -- counts below are about today.
                now() - interval '5 minutes', 'out')`);
  const MSG = psql(`select id from calls where site_id = ${MINE} order by id desc limit 1`);

  const browser = await chromium.launch();
  const page = await signIn(browser, 'caller@example.test');
  await page.waitForSelector('.dial', { timeout: 20000 });

  // --- the practice is genuinely not in the list ---------------------------
  const inQueue = await page.evaluate((id) => {
    const rows2 = [...document.querySelectorAll('[data-jump]')].map((b) => b.dataset.jump);
    return rows2.includes(String(id));
  }, MINE);
  yes('a practice called this morning is not in the queue', !inQueue);

  // --- finding them by the number on the screen ---------------------------
  yes('the ring-back box is on the dialer', await page.locator('#rbQ').count() === 1);
  await page.fill('#rbQ', PHONE.slice(-7));
  await page.waitForSelector('#ringback button[data-answer]', { timeout: 10000 });
  // The buttons are the only thing that takes the call: the row itself is
  // just the record. The first button is the message they are returning.
  const hit = page.locator(`#ringback button[data-site="${MINE}"][data-answer]`).first();
  yes('their number finds them', await hit.count() > 0, NAME.slice(0, 30));
  const hitText = await page.locator('#ringback').textContent();
  yes('and it says what we left them', /message|voicemail/i.test(hitText));

  // --- taking the call ----------------------------------------------------
  await hit.click();
  await page.waitForTimeout(800);
  const head = (await page.locator('#dialer h3').textContent()).trim();
  yes('taking the call puts them on the card', head.length > 0, head.slice(0, 30));
  eqq('and it is the practice that rang', await page.getAttribute('#dialer', 'data-site'), MINE);

  // The bug this file exists for. The form is built from the item's `need`,
  // so an item built by hand on the screen produced a form that asked
  // nothing — a caller would take the call, write a name down, and the
  // practice's file would be exactly as empty as before.
  await page.click('[data-out="reached"]');
  await page.waitForSelector('#detail .eyebrow', { timeout: 10000 });
  const labels = (await page.locator('#detail .eyebrow').allTextContents()).join(' | ');
  yes('the form still asks what we do not know', /Who handles referrals/.test(labels),
    labels.slice(0, 80));
  yes('and whether they see reps', /Do they see reps/.test(labels));

  await page.fill('#cSpoke', 'Marcy');
  await page.fill('#cRole', 'front desk');
  await page.fill('#cContact', 'Dana Ruiz');
  await page.fill('#cContactRole', 'referral coordinator');
  await page.click('#dSave');
  await page.waitForTimeout(1200);

  // --- what was written ---------------------------------------------------
  eqq('the call is written as an incoming one',
    psql(`select direction from calls where site_id = ${MINE} order by id desc limit 1`), 'in');
  eqq('and it is tied to the message it answers',
    psql(`select answers_call_id from calls where site_id = ${MINE} order by id desc limit 1`), MSG);
  eqq('what they said went into the file',
    psql(`select referral_contact from sites where id = ${MINE}`), 'Dana Ruiz');

  // An answered message is not still waiting for an answer. Without this the
  // ring-back box would keep offering the same practice every afternoon.
  await page.fill('#rbQ', '');
  await page.fill('#rbQ', PHONE.slice(-7));
  await page.waitForTimeout(900);
  const again = await page.locator('#ringback').textContent();
  yes('the message is no longer open', !/1 message|unanswered/i.test(again), again.slice(0, 60));

  // --- the queue was not robbed -------------------------------------------
  // A practice that was never in the queue must not consume a queue position
  // when it is logged, or the caller silently loses their next call.
  const nextUp = await page.locator('#dialer').getAttribute('data-site');
  yes('the caller is back on their own list', nextUp !== MINE, String(nextUp));
  yes('and the list still has work in it',
    (await page.locator('[data-jump]').count()) > 0);

  // --- somebody else's practice -------------------------------------------
  // The case that used to be impossible: a practice on nobody's list, which
  // the queue would never hand this caller, rings the office.
  await page.fill('#rbQ', psql(
    `select regexp_replace(phone,'[^0-9]','','g') from sites where id = ${THEIRS}`).slice(-7));
  await page.waitForTimeout(900);
  const other = page.locator(`#ringback button[data-site="${THEIRS}"]`).first();
  yes('a practice on nobody\'s list is findable by number', await other.count() > 0);
  if (await other.count()) {
    await other.click();
    await page.waitForTimeout(900);
    eqq('and it can be put in front of the caller',
      await page.getAttribute('#dialer', 'data-site'), THEIRS);
    await page.click('[data-out="reached"]');
    await page.waitForSelector('#detail .eyebrow', { timeout: 10000 });
    const l2 = (await page.locator('#detail .eyebrow').allTextContents()).join(' | ');
    yes('with the same form, asking the same gaps', /Who handles referrals/.test(l2));
    // Left unlogged on purpose: the counts below are about one inbound call
    // and one outbound one, and a second log here would blur them.
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }

  // --- a manager counting outbound calls ----------------------------------
  // The inbound call is a call, but it is not dialing. A productivity figure
  // that counts it tells the manager the caller made a call they did not
  // make — and because the reach rate is reached over dialled, it can put a
  // caller above what their dialling could have produced.
  const mgr = psql("select email from users where role = 'manager' order by id limit 1");
  if (mgr) {
    const m = await signIn(browser, mgr);
    const st = await m.evaluate(async () => {
      const r = await fetch('/api/calls/stats');
      return r.ok ? r.json() : null;
    });
    const mine = (st && st.by_caller || []).find((r) => Number(r.id) === Number(CALLER));
    yes('the manager screen has a row for the caller', !!mine);
    if (mine) {
      // One of each today: the voicemail they left, and the call that came
      // back. Before this, the screen said two dials.
      eqq('dials counted are the ones they dialled', mine.today, 1);
      eqq('and the call that came in is counted as that', mine.calls_in_today, 1);
      yes('so reach never exceeds what was dialled',
        Number(mine.reached_today) <= Number(mine.today),
        `${mine.reached_today}/${mine.today}`);
    }
    // And the one question leaving voicemails was always worth asking.
    yes('the screen can say whether voicemails come back',
      st && st.produced && 'messages_returned' in st.produced,
      st && st.produced ? `left=${st.produced.messages_left} back=${st.produced.messages_returned}` : '');
    await m.close();
  }

  yes('no console errors on the caller screen', page.__errors.length === 0,
    page.__errors.slice(0, 2).join(' | '));

  await browser.close();
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
