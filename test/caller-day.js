// The caller's day, replayed.
//
// A manager could already see exactly what a rep did all day — where they
// went, how long they were inside, whether the arrival checked out — and
// nothing at all about what a caller did. This is the other half, and what is
// worth testing is not that a list renders. It is that:
//
//   * the day is the business day, not the server's day in UTC;
//   * the quiet stretches between calls are on it, because a day of eleven
//     calls spread over five hours and a day of eleven calls in a row are
//     different days and used to look identical;
//   * a figure the app does not have is shown as a figure it does not have,
//     never as a zero that reads like nobody picked up the phone;
//   * and it is behind the same permission as the rep's.
//
// Needs the server on :3000 and the five demo accounts.

const { chromium } = require('playwright');
const { pickView } = require('./pick-view');
const { Client } = require('pg');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const TZ = process.env.BUSINESS_TZ || 'America/New_York';

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(56)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(56)} ${extra}`));
const is = (l, cond, extra = '') => (cond ? ok(l, extra) : bad(l, extra));

async function signIn(ctx, email) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    // Map tiles and anything else fetched from outside this origin cannot be
    // reached from a test box with no egress, and that is not a bug in the
    // page. A real page error still lands through pageerror above.
    if (/Failed to load resource|ERR_TUNNEL_CONNECTION_FAILED|ERR_NAME_NOT_RESOLVED/.test(m.text())) return;
    errors.push(`console: ${m.text()}`);
  });
  await page.goto(`${BASE}/login`);
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }),
    page.click('#go'),
  ]);
  return { page, errors };
}

const api = (page, path) => page.evaluate(async (p) => {
  const r = await fetch(p, { headers: { accept: 'application/json' } });
  return { status: r.status, body: r.ok ? await r.json() : await r.text() };
}, path);

(async () => {
  const db = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', database: 'routeboard' });
  await db.connect();
  const browser = await chromium.launch();

  const caller = (await db.query(
    "SELECT id, name FROM users WHERE role = 'caller' ORDER BY id LIMIT 1")).rows[0];
  const manager = (await db.query(
    "SELECT id FROM users WHERE role = 'manager' ORDER BY id LIMIT 1")).rows[0];
  const today = (await db.query(
    'SELECT (now() AT TIME ZONE $1)::date::text AS d', [TZ])).rows[0].d;

  // This suite owns the caller's calls for its run — the queue order, the
  // replay and the summary all read the same table.
  const callsBefore = (await db.query('SELECT coalesce(max(id),0) AS n FROM calls')).rows[0].n;
  const mine = async () => (await db.query(
    'SELECT * FROM calls WHERE id > $1 ORDER BY called_at', [callsBefore])).rows;
  const clean = async () => { await db.query('DELETE FROM calls WHERE id > $1', [callsBefore]); };
  await clean();

  const sites = (await db.query(
    `SELECT id, name FROM sites WHERE active AND phone IS NOT NULL
      ORDER BY n_ig DESC, id LIMIT 5`)).rows;

  // A morning, laid out on the clock: three calls close together, a long
  // quiet stretch, then two more. Written straight to the table because what
  // is under test is the reading of it, not the logging.
  const at = (h, m) => `('${today}'::date + interval '${h} hours ${m} minutes') AT TIME ZONE '${TZ}'`;
  const plant = async () => {
    await db.query(`INSERT INTO calls (site_id, user_id, called_at, outcome, spoke_with,
        contact_role, note, next_action, minutes, lead)
      VALUES ($1, $2, ${at(9, 0)}, 'reached', 'Jo Tran', 'nurse',
              'Wants the packet faxed', 'Fax it Monday', 6, 'lead')`, [sites[0].id, caller.id]);
    await db.query(`INSERT INTO calls (site_id, user_id, called_at, outcome, minutes)
      VALUES ($1, $2, ${at(9, 8)}, 'voicemail', 1)`, [sites[1].id, caller.id]);
    await db.query(`INSERT INTO calls (site_id, user_id, called_at, outcome, spoke_with, minutes)
      VALUES ($1, $2, ${at(9, 14)}, 'gatekeeper', 'front desk', 3)`, [sites[2].id, caller.id]);
    // 35 minutes of nothing
    await db.query(`INSERT INTO calls (site_id, user_id, called_at, outcome, spoke_with,
        minutes, appointment_at)
      VALUES ($1, $2, ${at(9, 52)}, 'reached', 'Pat', 9,
              now() + interval '8 days')`, [sites[3].id, caller.id]);
    // the last one has no length recorded at all
    await db.query(`INSERT INTO calls (site_id, user_id, called_at, outcome, callback_on)
      VALUES ($1, $2, ${at(10, 10)}, 'callback', current_date + 3)`, [sites[4].id, caller.id]);
  };
  await plant();

  // ------------------------------------------------------------ the gate ---
  console.log('=== who may watch somebody else work ===');
  {
    for (const who of ['rep', 'intake']) {
      const ctx = await browser.newContext();
      const { page } = await signIn(ctx, `${who}@example.test`);
      const r = await api(page, `/api/timeline?user_id=${caller.id}&date=${today}`);
      is(`a ${who} cannot replay a caller's day`, r.status === 403, String(r.status));
      await ctx.close();
    }
    // A caller has calls:read:all — they can see the call log. That must not
    // become a way to watch a colleague's whole day.
    const ctx = await browser.newContext();
    const { page } = await signIn(ctx, 'caller@example.test');
    const r = await api(page, `/api/timeline?user_id=${caller.id}&date=${today}`);
    is('nor can a caller, even of their own day', r.status === 403, String(r.status));
    await ctx.close();
  }

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const { page, errors } = await signIn(ctx, 'manager@example.test');

  // ------------------------------------------------------------ the day ----
  console.log('\n=== the day itself ===');
  const day = (await api(page, `/api/timeline?user_id=${caller.id}&date=${today}`)).body;
  {
    is('a manager gets the caller shape, not the rep one', day.kind === 'calls', day.kind);
    is('and it is not pretending to be a route', !day.stops && !day.trail);
    const calls = day.events.filter((e) => e.type === 'call');
    is('every call is on it', calls.length === 5, `${calls.length} calls`);
    is('in the order they were made',
      calls.map((c) => c.at).every((v, i, a) => !i || new Date(a[i - 1]) <= new Date(v)));
    is('each one says who was spoken to where that is known',
      calls[0].spoke_with === 'Jo Tran' && calls[0].contact_role === 'nurse');
    is('and what was written down', calls[0].note === 'Wants the packet faxed'
      && calls[0].next_action === 'Fax it Monday');
    is('a booked visit rides along', !!calls[3].appointment_at);
    is('so does an arranged call back', !!calls[4].callback_on);
    is('and a practice marked worth a visit', calls[0].lead === 'lead');
  }

  console.log('\n=== the quiet stretches ===');
  {
    const gaps = day.events.filter((e) => e.type === 'gap');
    is('the long stretch between calls is on the timeline', gaps.length >= 1, `${gaps.length}`);
    is('and it is about thirty-five minutes',
      gaps.some((g) => g.seconds > 30 * 60 && g.seconds < 40 * 60),
      gaps.map((g) => Math.round(g.seconds / 60) + 'm').join(', '));
    // Eight minutes between two calls is the next number being dialled, not a
    // stretch of the day worth a line of its own.
    is('short gaps are left off', !gaps.some((g) => g.seconds < 10 * 60));
    is('they are counted', day.summary.quiet_seconds > 30 * 60,
      `${Math.round(day.summary.quiet_seconds / 60)}m`);
  }

  console.log('\n=== counting it up ===');
  {
    const s = day.summary;
    is('calls logged', s.calls === 5, String(s.calls));
    is('reached someone who could answer', s.reached === 2, String(s.reached));
    is('spoke to anybody at all counts reception too', s.spoke_to_somebody === 3,
      String(s.spoke_to_somebody));
    is('visits booked', s.booked === 1, String(s.booked));
    is('call backs arranged', s.callbacks_set === 1, String(s.callbacks_set));
    is('practices marked worth a visit', s.leads === 1, String(s.leads));
    is('time on the phone is the sum of what was timed', s.on_phone_seconds === 19 * 60,
      `${s.on_phone_seconds / 60}m`);
    is('and it says how many calls that figure covers',
      s.timed_calls === 4 && s.untimed_calls === 1, `${s.timed_calls}/${s.calls}`);
    is('first to last spans the morning', s.day_span_seconds > 60 * 60,
      `${Math.round(s.day_span_seconds / 60)}m`);
    is('how many practices were rung', s.practices === 5, String(s.practices));
  }

  console.log('\n=== a figure the app does not have ===');
  {
    const last = day.events.filter((e) => e.type === 'call').pop();
    // The one that was never timed must come back as nothing, not as nought.
    // A zero here renders as "0 min" and reads like a call that never
    // connected, which is a different fact about a different call.
    is('an untimed call reports no length', last.seconds === null, String(last.seconds));
    is('and does not drag the total down', day.summary.on_phone_seconds === 19 * 60);
  }

  console.log('\n=== the business day, not the server day ===');
  {
    // The server runs in UTC on Render. A call logged at nine in the evening
    // Eastern is the next day in UTC, and filing it under tomorrow would move
    // a caller's evening work off the day they did it.
    const sid = sites[0].id;
    const r = await db.query(
      `INSERT INTO calls (site_id, user_id, called_at, outcome)
       VALUES ($1, $2, ('${today}'::date + interval '21 hours') AT TIME ZONE '${TZ}', 'no_answer')
       RETURNING id, (called_at AT TIME ZONE '${TZ}')::date::text AS biz`, [sid, caller.id]);
    is('an evening call is still that business day', r.rows[0].biz === today, r.rows[0].biz);
    const again = (await api(page, `/api/timeline?user_id=${caller.id}&date=${today}`)).body;
    is('and the replay has it', again.summary.calls === 6, String(again.summary.calls));
    await db.query('DELETE FROM calls WHERE id = $1', [r.rows[0].id]);
  }

  console.log('\n=== what never got rung ===');
  {
    await db.query(
      `UPDATE sites SET assigned_to = $1, assigned_by = $2,
              assigned_at = now() - interval '365 days'
        WHERE id = ANY($3::int[])`,
      [caller.id, manager.id, sites.map((s) => s.id)]);
    // one more on their list that nobody rang today
    const spare = (await db.query(
      `SELECT id FROM sites WHERE active AND phone IS NOT NULL
         AND id <> ALL($1::int[]) ORDER BY id LIMIT 1`, [sites.map((s) => s.id)])).rows[0];
    await db.query(
      `UPDATE sites SET assigned_to = $1, assigned_at = now() - interval '365 days'
        WHERE id = $2`, [caller.id, spare.id]);

    const r = (await api(page, `/api/timeline?user_id=${caller.id}&date=${today}`)).body;
    is('the list size is reported', r.summary.list_size >= 6, String(r.summary.list_size));
    is('and so is what went unrung', r.summary.unrung_count >= 1, String(r.summary.unrung_count));
    is('the unrung practices are named', r.unrung.some((x) => x.id === spare.id));
    is('a practice that was rung is not among them',
      !r.unrung.some((x) => x.id === sites[0].id));
  }

  // ----------------------------------------------------------- the picker --
  console.log('\n=== the day picker ===');
  {
    const plain = (await api(page, '/api/days')).body;
    is('route days only, by default', plain.every((d) => d.kind === 'route'));
    const both = (await api(page, '/api/days?include=calls')).body;
    is('and the caller days when asked for', both.some((d) => d.kind === 'calls'));
    const row = both.find((d) => d.kind === 'calls' && d.user_id === caller.id
      && String(d.plan_date).slice(0, 10) === today);
    is('the caller day is there', !!row);
    is('labelled with how many calls', row && row.calls === 5, row && String(row.calls));
    is('and who made them', row && row.rep_name === caller.name, row && row.rep_name);
  }

  // ---------------------------------------------------------- the summary --
  console.log('\n=== the caller over ninety days ===');
  {
    const r = (await api(page, `/api/callers/${caller.id}?days=90`)).body;
    is('it totals the calls', r.totals.calls >= 5, String(r.totals.calls));
    is('and how many reached a human', r.totals.answered >= 3, String(r.totals.answered));
    is('and what came of them', r.totals.booked >= 1 && r.totals.leads >= 1);
    is('it says how much of the time figure is real',
      r.totals.timed < r.totals.calls, `${r.totals.timed}/${r.totals.calls}`);
    is('where the dialling went is listed', r.sites.length >= 5, String(r.sites.length));
    is('busiest practice first',
      r.sites.every((s, i, a) => !i || a[i - 1].calls >= s.calls));
    is('and what they wrote down', r.notes.some((n) => /packet faxed/.test(n.note || '')));

    const rep = (await db.query("SELECT id FROM users WHERE role='rep' ORDER BY id LIMIT 1")).rows[0];
    const empty = (await api(page, `/api/callers/${rep.id}?days=90`)).body;
    is('a rep has no calls, and that is a zero not an error', empty.totals.calls === 0);
    const none = await api(page, '/api/callers/999999?days=90');
    is('an unknown person is a 404', none.status === 404, String(none.status));
  }

  // ------------------------------------------------------------ on screen --
  console.log('\n=== on the screen ===');
  {
    // The day replay lives under Review, next to the visit log, which is the
    // same question at a finer grain. It sat under Map for a while because
    // that is where the GPS trail is drawn — which is where the data comes
    // from, not what the screen is for.
    await page.goto(`${BASE}/review`, { waitUntil: 'networkidle' });
    // Through the helper rather than clicking: at phone width the row of tabs
    // becomes a dropdown. The replay lives inside "By person" now — it was a
    // tab of its own when Review was organised by where the data came from.
    await pickView(page, 'nav.tabs', 'person');
    await page.waitForTimeout(1500);
    // Picking the person filters the day list to theirs.
    await page.selectOption('#pnWho', String(caller.id)).catch(() => {});
    await page.waitForTimeout(1200);
    const opts = await page.$$eval('#tlDay option', (o) => o.map((x) => x.value));
    const want = `${caller.id}|${today}`;
    is("the caller's day is in the picker", opts.includes(want), want);
    await page.selectOption('#tlDay', want);
    await page.waitForTimeout(1200);

    const tiles = await page.$eval('#tlStats', (e) => e.innerText);
    is('the tiles say what they are counting', /Calls logged/.test(tiles)
      && /On the phone/.test(tiles) && /Between calls/.test(tiles), tiles.replace(/\n/g, ' '));
    const body = await page.$eval('#tlBody', (e) => e.innerText);
    is('a practice that was rung is named', body.includes(sites[0].name.slice(0, 18)));
    is('the quiet stretch is shown in words', /between calls/.test(body));
    is('the untimed call says so rather than showing nought',
      /length not recorded/.test(body), '');
    is('and the unrung practices get a footnote', /went unrung/.test(body));

    // No map on this one, and nothing from the rep's day left lying around.
    is('no stops language on a caller day', !/planned stop/.test(body));

    await page.click('[data-caller]');
    await page.waitForTimeout(1000);
    const sheet = await page.$eval('.sheet', (e) => e.innerText);
    is('the caller summary opens', /Last 90 days/.test(sheet));
    is('and reports what the dialling produced', /Visits booked/.test(sheet));

    is('no console errors anywhere in that', errors.length === 0, errors.join(' | '));
  }

  await ctx.close();
  await browser.close();
  await clean();
  await db.query(
    'UPDATE sites SET assigned_to = NULL, assigned_by = NULL, assigned_at = NULL WHERE assigned_to = $1',
    [caller.id]);
  await db.end();

  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})();
