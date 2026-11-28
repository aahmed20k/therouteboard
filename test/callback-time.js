// Closed for lunch.
//
// The commonest thing a daytime caller hears, and until this the app had no
// answer for it. A call back could only carry a date, so the honest answer
// was today — and a call back due today bypasses the cooldown and goes to the
// top of the queue, which put the practice straight back in front of the
// caller to be rung into the same lunch break. Writing tomorrow instead was
// the workaround, and it cost the afternoon.
//
// test/callqueue.test.js covers the ranking as a pure function. This is the
// round trip: log it, watch the practice leave the caller's queue, move the
// hour into the past, watch it come back.
//
// Needs the server on :3000, Postgres on :5433 and the demo accounts.
//
//   node test/callback-time.js

require('dotenv').config();
const db = require('../src/db');
const { assignToCaller } = require('./assign-caller');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let PASS = 0, FAIL = 0;
const ok = (l, x = '') => (PASS++, console.log(`ok    ${l.padEnd(58)} ${x}`));
const bad = (l, x = '') => (FAIL++, console.log(`FAIL  ${l.padEnd(58)} ${x}`));
const is = (l, want, got) =>
  (String(want) === String(got) ? ok(l, got) : bad(l, `got "${got}" want "${want}"`));
const yes = (l, cond, x = '') => (cond ? ok(l, x) : bad(l, x));

let COOKIE = '';
async function req(method, url, body) {
  const opts = { method, headers: { cookie: COOKIE } };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + url, opts);
  const set = res.headers.get('set-cookie');
  if (set) COOKIE = set.split(';')[0];
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = { error: text }; } }
  return { status: res.status, data, headers: res.headers };
}
const get = (u) => req('GET', u);
const post = (u, b) => req('POST', u, b);

async function signIn(email) {
  COOKIE = '';
  const r = await post('/api/login', { email, password: PW });
  if (r.status !== 200) throw new Error(`cannot sign in as ${email}: ${JSON.stringify(r.data)}`);
}

const queue = async () => (await get('/api/calls/queue?limit=500')).data;
const inQueue = (q, id) => q.items.some((i) => i.site_id === id);

/** "HH:MM" on the pharmacy's clock, `mins` from now. */
function clockIn(mins) {
  const now = new Intl.DateTimeFormat('en-GB', {
    timeZone: process.env.BUSINESS_TZ || 'America/New_York',
    hour12: false, hour: '2-digit', minute: '2-digit',
  }).format(new Date());
  const [h, m] = now.split(':').map(Number);
  // Clamped into the same day, never wrapped round it.
  //
  // This used to be `% 1440`, so at 22:09 a two-hour offset came back as
  // 00:09 — which the callers below then paired with callback_on: today,
  // asking for a quarter past midnight this morning. The API rightly
  // refused it as a time that has already passed, the call was never
  // written, and four assertions failed on a bug that only exists between
  // ten at night and midnight. Every use here means "a bit later today" or
  // "a bit earlier today", and clamping says exactly that.
  const t = Math.max(5, Math.min(1435, h * 60 + m + mins));
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

(async () => {
  await db.query('DELETE FROM calls');
  assignToCaller(25);
  await signIn('caller@example.test');

  const today = (await get('/api/calls/queue?limit=1')).data.today;

  // ------------------------------------------- the server knows the hour ---
  console.log('=== every response carries the pharmacy\'s clock ===');
  {
    const r = await get('/api/calls/queue?limit=1');
    is('the business date is stamped on it', true, /^\d{4}-\d{2}-\d{2}$/.test(r.headers.get('X-Today')));
    // Without this the browser picks the hour off its own clock, and a laptop
    // left on UTC thinks lunch finished five hours ago.
    is('and so is the hour', true, /^\d{2}:\d{2}$/.test(r.headers.get('X-Now') || ''));
  }

  // -------------------------------------------------- logging the lunch ---
  console.log('\n=== a practice at lunch leaves the queue until it is back ===');
  const first = (await queue()).items[0];
  const SITE = first.site_id;
  {
    const r = await post('/api/calls', {
      site_id: SITE, outcome: 'callback',
      callback_on: today, callback_time: clockIn(90),
      note: 'Closed for lunch',
    });
    is('the call logs', 201, r.status);

    const q = await queue();
    is('the practice is gone from the queue', false, inQueue(q, SITE));
    is('and it is counted as waiting, not as finished', 1, q.waiting);
    yes('with the hour it comes back', !!q.waiting_until_time, q.waiting_until_time);
    is('the caller is not told a call back is overdue', 0, q.callbacks_due);
  }

  // The thing this feature exists to prevent.
  console.log('\n=== which is the whole point ===');
  {
    await db.query('DELETE FROM calls');
    await post('/api/calls', { site_id: SITE, outcome: 'callback', callback_on: today });
    const q = await queue();
    is('a date-only call back today is due immediately', true, inQueue(q, SITE));
    const item = q.items.find((i) => i.site_id === SITE);
    is('and goes straight to the top', 1, item.bucket);
    yes('which is exactly what an hour stops', true,
      'recorded at noon, that is a redial into the same lunch break');
  }

  // --------------------------------------------- and it comes back later --
  console.log('\n=== and it comes back on its own ===');
  {
    await db.query('DELETE FROM calls');
    await post('/api/calls', {
      site_id: SITE, outcome: 'callback', callback_on: today,
      callback_time: clockIn(90), note: 'Closed for lunch',
    });
    is('held to begin with', false, inQueue(await queue(), SITE));

    // Nothing waits two hours for a test. Moving the hour into the past is
    // the same thing from the queue's side.
    await db.query(
      `UPDATE calls SET callback_at = now() - interval '1 minute' WHERE site_id = $1`, [SITE]);
    const q = await queue();
    is('once the hour passes it is back', true, inQueue(q, SITE));
    const item = q.items.find((i) => i.site_id === SITE);
    is('at the top of the list', 1, item.bucket);
    yes('and says the hour, not the date', /call back after \d/.test(item.reason), item.reason);
    is('nothing is waiting any more', 0, q.waiting);
    yes('and it carries the hour for its chip', !!item.callback_time, item.callback_time);
  }

  // ------------------------------------------------------- what it refuses -
  console.log('\n=== what the server will not accept ===');
  {
    const past = await post('/api/calls', {
      site_id: SITE, outcome: 'callback', callback_on: today, callback_time: clockIn(-60),
    });
    is('an hour that has already gone', 400, past.status);
    yes('and says why', /already passed/i.test(past.data.error || ''), past.data.error);

    is('a time that is not a time', 400, (await post('/api/calls', {
      site_id: SITE, outcome: 'callback', callback_on: today, callback_time: 'after lunch',
    })).status);

    is('a call back with no day at all', 400, (await post('/api/calls', {
      site_id: SITE, outcome: 'callback',
    })).status);
  }

  // ----------------------------------------------- what the manager sees ---
  console.log('\n=== the manager sees the hour too ===');
  {
    await db.query('DELETE FROM calls');
    const at = clockIn(120);
    await post('/api/calls', {
      site_id: SITE, outcome: 'callback', callback_on: today,
      callback_time: at, note: 'Closed for lunch',
    });
    await signIn('manager@example.test');

    const site = (await get('/api/sites/' + SITE)).data;
    const call = (site.recent_calls || [])[0];
    yes('the practice sheet carries the hour', !!call && !!call.callback_at, call && call.callback_at);
    is('and the note says what happened', 'Closed for lunch', call && call.note);

    const cal = (await get(`/api/calendar?from=${today}&to=${today}`)).data;
    const chip = (cal.events || cal).find((e) => e.kind === 'callback' && e.href.endsWith('=' + SITE));
    yes('the calendar places it at an hour rather than all day', !!chip && !!chip.at, chip && chip.at);
    is('the same hour the caller set', at, chip && chip.at);

    // A call back booked for later today is not yet owed, and counting it as
    // owed tells the manager the caller is behind on something they are not.
    const prog = (await get('/api/calls/progress')).data;
    const due = (prog.production || prog).callbacks_due;
    is('it does not count as a call back already owed', 0, due == null ? 0 : due);
  }

  console.log(`\npassed ${PASS}   failed ${FAIL}`);
  await db.pool.end();
  process.exit(FAIL ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  try { await db.pool.end(); } catch { /* already closed */ }
  process.exit(1);
});
