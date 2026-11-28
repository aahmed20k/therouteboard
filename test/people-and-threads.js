// Taking somebody off the app and putting them back, bringing people into a
// conversation, and deleting a route the rep has already started.
//
// The three of these share a shape: each one lets a manager undo something
// the app previously had no way out of, and each one has to do it without
// destroying the record of what happened. That is what is tested here —
// not that the button exists, but that the history survives it.
//
// Needs the server on :3000 and the demo accounts.

const { chromium } = require('playwright');
const { Client } = require('pg');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(56)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(56)} ${extra}`));
const is = (l, cond, extra = '') => (cond ? ok(l, extra) : bad(l, extra));

async function signIn(ctx, email) {
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`);
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }),
    page.click('#go'),
  ]);
  return page;
}

const call = (page, method, path, body) => page.evaluate(async (a) => {
  const opts = { method: a.method, headers: {} };
  if (a.body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(a.body);
  }
  const r = await fetch(a.path, opts);
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = { error: text }; }
  return { status: r.status, body: json };
}, { method, path, body });

(async () => {
  const db = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', database: 'routeboard' });
  await db.connect();
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await signIn(ctx, 'manager@example.test');
  const me = (await call(page, 'GET', '/api/me')).body;
  const myId = me.user.id;

  // ------------------------------------------------- removing a person ---
  const victim = (await db.query(
    `SELECT id, name FROM users
      WHERE role = 'caller' AND active AND removed_at IS NULL LIMIT 1`)).rows[0];

  if (!victim) {
    ok('a person can be removed', 'no caller to remove');
  } else {
    // What they did, before.
    const workBefore = Number((await db.query(
      `SELECT (SELECT count(*) FROM calls WHERE user_id = $1)
             + (SELECT count(*) FROM visits WHERE user_id = $1) n`,
      [victim.id])).rows[0].n);

    const gone = await call(page, 'POST', `/api/users/${victim.id}/remove`, {});
    is('a person can be removed', gone.status === 200, `${gone.status}`);

    const list = (await call(page, 'GET', '/api/users')).body;
    is('and comes off the People list',
      !list.some((u) => u.id === victim.id), `${list.length} left`);

    const removedList = (await call(page, 'GET', '/api/users?removed=1')).body;
    is('onto the removed list instead',
      removedList.some((u) => u.id === victim.id));

    // The point of not deleting the row.
    const workAfter = Number((await db.query(
      `SELECT (SELECT count(*) FROM calls WHERE user_id = $1)
             + (SELECT count(*) FROM visits WHERE user_id = $1) n`,
      [victim.id])).rows[0].n);
    is('everything they did is still there', workAfter === workBefore,
      `${workBefore} before, ${workAfter} after`);

    const sessions = Number((await db.query(
      "SELECT count(*) n FROM session WHERE (sess->'user'->>'id')::int = $1",
      [victim.id])).rows[0].n);
    is('and they are signed out everywhere', sessions === 0, `${sessions} sessions`);

    // They cannot get back in.
    const theirCtx = await browser.newContext();
    const theirPage = await theirCtx.newPage();
    await theirPage.goto(`${BASE}/login`);
    const email = (await db.query('SELECT email FROM users WHERE id = $1', [victim.id])).rows[0].email;
    await theirPage.fill('#email', email);
    await theirPage.fill('#pw', PW);
    await theirPage.click('#go');
    await theirPage.waitForTimeout(2500);
    is('a removed person cannot sign in',
      theirPage.url().includes('/login'), theirPage.url().replace(BASE, ''));
    await theirCtx.close();

    const back = await call(page, 'POST', `/api/users/${victim.id}/restore`, {});
    is('and can be brought back', back.status === 200
      && back.body.user && back.body.user.active === true);

    const backCtx = await browser.newContext();
    const backPage = await backCtx.newPage();
    await backPage.goto(`${BASE}/login`);
    await backPage.fill('#email', email);
    await backPage.fill('#pw', PW);
    await backPage.click('#go');
    await backPage.waitForTimeout(2500);
    is('after which they can sign in again', !backPage.url().includes('/login'));
    await backCtx.close();
  }

  // Nobody can remove themselves, and the last manager cannot be removed —
  // either would lock everybody out of People with no way back from inside
  // the app.
  const self = await call(page, 'POST', `/api/users/${myId}/remove`, {});
  is('you cannot remove yourself', self.status === 400, `${self.status}`);

  const managers = Number((await db.query(
    "SELECT count(*) n FROM users WHERE role='manager' AND active AND removed_at IS NULL")).rows[0].n);
  if (managers === 1) {
    const demote = await call(page, 'PATCH', `/api/users/${myId}`, { role: 'rep' });
    is('nor demote the last manager', demote.status === 400, `${demote.status}`);
  } else {
    ok('nor demote the last manager', `${managers} managers, not the last one`);
  }

  // A rep cannot do any of this.
  const repCtx = await browser.newContext();
  const repPage = await signIn(repCtx, 'rep@example.test');
  const repTry = await call(repPage, 'POST', `/api/users/${myId}/remove`, {});
  is('a rep cannot remove anybody', repTry.status === 403, `${repTry.status}`);
  await repCtx.close();

  // ------------------------------------- bringing people into a thread ---
  const site = (await db.query('SELECT id, name FROM sites WHERE active LIMIT 1')).rows[0];
  const thread = (await call(page, 'GET', `/api/chat/site/${site.id}`)).body;
  const cid = thread.conversation.id;

  const team = (await call(page, 'GET', '/api/chat/people')).body;
  is('the team can still be listed', Array.isArray(team) && team.length > 0,
    `${team.length} people`);

  const other = team.find((u) => u.id !== myId);
  const added = await call(page, 'POST', `/api/chat/${cid}/people`, { user_ids: [other.id] });
  is('somebody can be brought into a practice thread', added.status === 200
    && added.body.people.some((u) => u.id === other.id), other.name);

  const reread = (await call(page, 'GET', `/api/chat/${cid}`)).body;
  is('and the thread says who is in it',
    (reread.people || []).some((u) => u.id === other.id));

  // Being in it is about being told, not about being let in: everyone could
  // already read every thread and that has not changed.
  const theirCtx2 = await browser.newContext();
  const theirPage2 = await signIn(theirCtx2, 'intake@example.test');
  const canRead = await call(theirPage2, 'GET', `/api/chat/${cid}`);
  is('somebody not in it can still read it', canRead.status === 200, `${canRead.status}`);
  await theirCtx2.close();

  const notices = Number((await db.query(
    `SELECT count(*) n FROM notifications
      WHERE user_id = $1 AND kind = 'chat_added'`,
    [other.id])).rows[0].n);
  is('and they were told once', notices >= 1, `${notices}`);

  const off = await call(page, 'DELETE', `/api/chat/${cid}/people/${other.id}`);
  is('they can be taken out again', off.status === 200
    && !off.body.people.some((u) => u.id === other.id));

  const dmThread = (await call(page, 'GET', `/api/chat/with/${other.id}`)).body;
  const dmAdd = await call(page, 'POST', `/api/chat/${dmThread.conversation.id}/people`,
    { user_ids: [myId] });
  is('a direct message takes no third person', dmAdd.status === 400, `${dmAdd.status}`);

  // --------------------------------- deleting a route already started ---
  const zone = (await db.query(
    'SELECT z.name FROM zones z JOIN sites s ON s.zone_id = z.id GROUP BY z.name LIMIT 1')).rows[0];
  const rep = (await db.query(
    "SELECT id FROM users WHERE role='rep' AND active AND removed_at IS NULL LIMIT 1")).rows[0];
  const today = (await call(page, 'GET', '/api/map/config')).body.today;

  await db.query('DELETE FROM day_plans WHERE user_id = $1 AND plan_date = $2::date',
    [rep.id, today]);
  const made = await call(page, 'POST', '/api/plan',
    { zone: zone.name, stops: 4, date: today, user_id: rep.id });
  const plan = made.body.plan || made.body;
  is('a route can be built to delete', made.status === 201 && plan.id, `${made.status}`);

  // Work one stop, so the day counts as started.
  await call(page, 'PATCH', `/api/plan/stops/${plan.stops[0].stop_id}`,
    { status: 'skipped', skip_reason: 'closed' });

  const refused = await call(page, 'DELETE', `/api/schedule/${plan.id}`);
  is('a started route is not deleted on one click', refused.status === 409
    && refused.body.needs_confirm === true, `${refused.status}`);
  is('and the refusal says how much has been worked',
    Number(refused.body.started) > 0, `${refused.body.started}`);

  const visitsBefore = Number((await db.query(
    'SELECT count(*) n FROM visits WHERE plan_id = $1', [plan.id])).rows[0].n);

  const forced = await call(page, 'DELETE', `/api/schedule/${plan.id}`, { force: true });
  is('but it goes when you say so', forced.status === 200, `${forced.status}`);

  const left = Number((await db.query(
    'SELECT count(*) n FROM day_plans WHERE id = $1', [plan.id])).rows[0].n);
  is('and the day is off the diary', left === 0);

  // The whole point: the plan goes, the record of what happened does not.
  const orphaned = Number((await db.query(
    'SELECT count(*) n FROM visits WHERE plan_id IS NULL AND stop_id IS NULL')).rows[0].n);
  is('the visits that happened under it are kept',
    orphaned >= visitsBefore, `${visitsBefore} were on that plan`);

  // ------------------------------------------------- changing a name ---
  //
  // People get married, go by something other than what was typed on the
  // invite, or were entered wrong in the first place. Until now the only way
  // to change one was to delete the account and start again, which would have
  // taken their history with it.
  const toRename = (await db.query(
    `SELECT id, name FROM users
      WHERE role = 'rep' AND active AND removed_at IS NULL LIMIT 1`)).rows[0];

  if (!toRename) {
    ok('a name can be changed', 'no rep to rename');
  } else {
    const was = toRename.name;
    const renamed = await call(page, 'PATCH', `/api/users/${toRename.id}`,
      { name: 'Renamed Person' });
    is('a name can be changed', renamed.status === 200
      && renamed.body.name === 'Renamed Person', `${renamed.status}`);

    // It is their name everywhere, not a label on one screen.
    const onDash = (await call(page, 'GET', '/api/dashboard')).body;
    is('and it reaches the rest of the app',
      (onDash.by_rep || []).some((r) => r.name === 'Renamed Person'));

    const blank = await call(page, 'PATCH', `/api/users/${toRename.id}`, { name: '   ' });
    is('an empty name is refused', blank.status === 400, `${blank.status}`);

    const long = await call(page, 'PATCH', `/api/users/${toRename.id}`,
      { name: 'x'.repeat(200) });
    is('and one that would not fit anywhere', long.status === 400, `${long.status}`);

    const still = (await db.query('SELECT name FROM users WHERE id = $1',
      [toRename.id])).rows[0].name;
    is('a refused change leaves the name alone', still === 'Renamed Person', still);

    await call(page, 'PATCH', `/api/users/${toRename.id}`, { name: was });

    const repCtx2 = await browser.newContext();
    const repPage2 = await signIn(repCtx2, 'rep@example.test');
    const repRename = await call(repPage2, 'PATCH', `/api/users/${toRename.id}`,
      { name: 'Not allowed' });
    is('a rep cannot rename anybody', repRename.status === 403, `${repRename.status}`);
    await repCtx2.close();
  }

  // ------------------------------------------- invited, or already in ---
  //
  // "Invite pending" was `invite_token IS NOT NULL`, and pressing "Invite
  // link" on an account that already signs in mints a new token. So somebody
  // who had been using the app for a week — with their last sign-in on the
  // row beside it — was labelled as never having arrived.
  const inUse = (await db.query(
    `SELECT id, email FROM users
      WHERE password_hash IS NOT NULL AND active AND removed_at IS NULL
        AND email <> 'manager@example.test' LIMIT 1`)).rows[0];

  if (!inUse) {
    ok('somebody who signs in is not "invite pending"', 'nobody with a password');
  } else {
    // confirm: true, because issuing a link for somebody who already signs
    // in is a password reset and now has to be asked for twice. What this
    // test is about — how the People tab labels the link afterwards — has
    // not changed.
    await call(page, 'POST', `/api/users/${inUse.id}/invite`, { confirm: true });
    const after = (await call(page, 'GET', '/api/users')).body.find((u) => u.id === inUse.id);
    is('somebody who signs in is not "invite pending"',
      after.has_password === true, `has_password ${after.has_password}`);
    is('and the outstanding link is reported as what it is',
      after.invite_pending === true, 'a reset link, not a pending account');

    // Signing in with their own password settles the unused link: it cannot
    // be the way in any more, and a live link in an inbox still opens the
    // account.
    const theirCtx = await browser.newContext();
    const theirPage = await theirCtx.newPage();
    await theirPage.goto(`${BASE}/login`);
    await theirPage.fill('#email', inUse.email);
    await theirPage.fill('#pw', PW);
    await theirPage.click('#go');
    await theirPage.waitForTimeout(2500);
    await theirCtx.close();

    const settled = (await call(page, 'GET', '/api/users')).body.find((u) => u.id === inUse.id);
    is('and signing in clears the unused link',
      settled.invite_pending === false, `invite_pending ${settled.invite_pending}`);
  }

  // ---------------------------------- archiving a route already started ---
  //
  // Archiving is the gentler of the two: it keeps a full copy and can be
  // restored. It still refused a started route outright, which made a route
  // from a cancelled trip impossible to get rid of for ever.
  await db.query('DELETE FROM day_plans WHERE user_id = $1 AND plan_date = $2::date',
    [rep.id, today]);
  const second = await call(page, 'POST', '/api/plan',
    { zone: zone.name, stops: 4, date: today, user_id: rep.id });
  const plan2 = second.body.plan || second.body;
  await call(page, 'PATCH', `/api/plan/stops/${plan2.stops[0].stop_id}`,
    { status: 'skipped', skip_reason: 'closed' });

  const noForce = await call(page, 'POST', '/api/history/archive',
    { kind: 'route', id: plan2.id });
  is('archiving a started route asks first', noForce.status === 409
    && noForce.body.needs_confirm === true, `${noForce.status}`);

  const withForce = await call(page, 'POST', '/api/history/archive',
    { kind: 'route', id: plan2.id, force: true });
  is('and goes through when you say so', withForce.status === 200, `${withForce.status}`);

  const inArchive = (await call(page, 'GET', '/api/archive')).body.items || [];
  const entry = inArchive.find((x) => x.kind === 'route' && x.ref_id === plan2.id);
  is('the archived route is recoverable', !!entry, entry ? entry.label : 'not in the archive');
  if (entry) {
    const restored = await call(page, 'POST', `/api/archive/${entry.id}/restore`, {});
    is('and restores', restored.status === 200, `${restored.status}`);
  } else {
    bad('and restores', 'nothing to restore');
  }

  // The one rule that is a rule: a visit being written right now cannot be
  // moved out from under the rep writing it, confirmed or not.
  const live = (await db.query(
    "SELECT id FROM visits WHERE status = 'in_progress' LIMIT 1")).rows[0];
  if (live) {
    const tryLive = await call(page, 'POST', '/api/history/archive',
      { kind: 'visit', id: live.id, force: true });
    is('a visit happening right now is still refused', tryLive.status === 409
      && !tryLive.body.needs_confirm, `${tryLive.status}`);
  } else {
    ok('a visit happening right now is still refused', 'none in progress to try');
  }

  // Everything this suite made, taken back out. A test that leaves a route in
  // the diary is a test that fails a different suite on the next run, in a
  // way that looks like a bug in the app — which is exactly what it did.
  await db.query('DELETE FROM day_plans WHERE user_id = $1 AND plan_date = $2::date',
    [rep.id, today]);
  await db.query('DELETE FROM conversation_people');
  await db.query(
    "DELETE FROM archived_items WHERE kind = 'route' AND archived_at > now() - interval '1 hour'");

  // -------------------------------------- a caller works their own list ---
  //
  // The queue used to hand every caller the whole territory the moment they
  // signed in — a few hundred practices nobody had asked them to ring — which
  // makes assigning a list meaningless. A rep with no route sees an empty
  // day; a caller with no list should too.
  const caller = (await db.query(
    "SELECT id, email FROM users WHERE role = 'caller' AND active AND removed_at IS NULL LIMIT 1"
  )).rows[0];

  if (!caller) {
    ok('a caller with nothing assigned has an empty queue', 'no caller account');
  } else {
    await db.query('UPDATE sites SET assigned_to = NULL, assign_due = NULL WHERE assigned_to = $1',
      [caller.id]);

    const callerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const callerPage = await signIn(callerCtx, caller.email);

    const empty = await call(callerPage, 'GET', '/api/calls/queue?limit=500');
    is('a caller with nothing assigned has an empty queue',
      empty.body.total === 0, `${empty.body.total} practices`);
    is('and the queue says it is their own list',
      empty.body.own_list === true && empty.body.assigned === 0);

    await callerPage.goto(`${BASE}/calls`);
    await callerPage.waitForTimeout(3000);
    const said = await callerPage.evaluate(() => {
      const d = document.querySelector('.dial-done');
      return d ? d.innerText : '';
    });
    is('the screen says nothing has been assigned rather than nothing is left',
      /assigned to you/i.test(said), said.split('\n')[0] || '(nothing)');

    // Give them a list; it is exactly that list that appears.
    const someSites = (await db.query(
      'SELECT id FROM sites WHERE active AND phone IS NOT NULL LIMIT 9')).rows.map((r) => r.id);
    await db.query('UPDATE sites SET assigned_to = $1 WHERE id = ANY($2::int[])',
      [caller.id, someSites]);

    const given = await call(callerPage, 'GET', '/api/calls/queue?limit=500');
    is('once a list is assigned, that is the queue',
      given.body.assigned === someSites.length
      && given.body.total <= someSites.length && given.body.total > 0,
      `${given.body.total} of ${given.body.assigned} assigned`);

    const ids = new Set(someSites);
    is('and nothing outside the list is in it',
      (given.body.items || []).every((i) => ids.has(i.site_id)));

    await db.query('UPDATE sites SET assigned_to = NULL WHERE assigned_to = $1', [caller.id]);
    await callerCtx.close();
  }

  // --------------------------------------------- the chrome never moves ---
  const widths = [];
  for (const path of ['/dashboard', '/sites', '/email', '/help', '/manage', '/calendar']) {
    const r = await page.goto(`${BASE}${path}`).catch(() => null);
    if (!r || r.status() >= 400) continue;
    await page.waitForTimeout(900);
    widths.push(await page.evaluate(() => {
      const el = document.querySelector('header.top .wrap');
      const b = el.getBoundingClientRect();
      return `${Math.round(b.left)}/${Math.round(b.width)}`;
    }));
  }
  is('the navigation is the same width on every page',
    new Set(widths).size === 1, [...new Set(widths)].join(' '));

  await ctx.close();
  await browser.close();
  await db.end();

  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
