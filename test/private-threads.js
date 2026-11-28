// A conversation only the people in it can see, and keeping one unread.
//
// Until this, being added to a conversation granted nothing. The
// `conversation_people` table decided who got a notification and that was
// all — every room was readable by everyone with an account. A screen that
// lets you choose who is in a conversation says, as plainly as a screen can,
// that the people you did not choose cannot see it. That was not true.
//
// Two things stay as they were, on purpose, and this suite pins both down so
// a later change to the visibility rule cannot quietly take them with it:
//
//   practice threads   open to everyone. The thread belongs to the practice,
//                      not the people in it: a rep starting next spring opens
//                      it and reads what a caller worked out last year.
//   direct messages    the two people in them, as before. Already true, and
//                      asserted here because this suite rewrote the rule that
//                      made it true.
//
// A leak in a list is the quiet kind — no error, just a line of somebody
// else's words under their name — so the non-member checks cover listing and
// the unread count as well as opening and posting.
//
// Needs the server on :3000, Postgres on :5433 and the demo accounts.
//
//   node test/private-threads.js

require('dotenv').config();
const db = require('../src/db');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let PASS = 0, FAIL = 0;
const ok = (l, x = '') => (PASS++, console.log(`ok    ${l.padEnd(58)} ${x}`));
const bad = (l, x = '') => (FAIL++, console.log(`FAIL  ${l.padEnd(58)} ${x}`));
const is = (l, want, got) =>
  (String(want) === String(got) ? ok(l, got) : bad(l, `got "${got}" want "${want}"`));
const yes = (l, cond, x = '') => (cond ? ok(l, x) : bad(l, x));

// One cookie jar per person, so three of them can be signed in at once.
const JARS = {};
async function req(who, method, url, body) {
  const opts = { method, headers: {} };
  if (JARS[who]) opts.headers.cookie = JARS[who];
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + url, opts);
  const set = res.headers.get('set-cookie');
  if (set) JARS[who] = set.split(';')[0];
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = { error: text }; } }
  return { status: res.status, data };
}
const get = (who, u) => req(who, 'GET', u);
const post = (who, u, b) => req(who, 'POST', u, b);
const del = (who, u) => req(who, 'DELETE', u);

async function signIn(who) {
  JARS[who] = null;
  const r = await post(who, '/api/login', { email: `${who}@example.test`, password: PW });
  if (r.status !== 200) throw new Error(`cannot sign in as ${who}: ${JSON.stringify(r.data)}`);
  return r.data.user;
}

const listOf = async (who) => ((await get(who, '/api/chat')).data.conversations || []);
const sees = async (who, id) => (await listOf(who)).some((c) => c.id === id);

(async () => {
  const people = {};
  for (const who of ['rep', 'caller', 'manager', 'intake']) people[who] = await signIn(who);

  const made = [];          // conversations this suite created
  const said = [];          // messages it left in conversations it did not

  // --------------------------------------------- a thread for three people -
  console.log('=== a group conversation is only for the people in it ===');
  let ROOM = null;
  {
    const r = await post('rep', '/api/chat/rooms',
      { title: `Dayton push ${Date.now() % 100000}`, user_ids: [people.caller.id] });
    is('it is created', 201, r.status);
    ROOM = r.data.conversation.id;
    made.push(ROOM);
    is('as a room', 'room', r.data.conversation.kind);
    is('and not the team-wide one', false, r.data.conversation.everyone);
    is('with both people in it', 2, (r.data.people || []).length);

    await post('rep', `/api/chat/${ROOM}`, { body: 'only the two of us' });

    yes('the person who made it sees it', await sees('rep', ROOM));
    yes('so does the one put in it', await sees('caller', ROOM));
    yes('a manager does not', !(await sees('manager', ROOM)));
    yes('and neither does anybody else', !(await sees('intake', ROOM)));
  }

  console.log('\n=== and an outsider cannot reach it any other way ===');
  {
    is('opening it is a 404, not a 403', 404, (await get('manager', `/api/chat/${ROOM}`)).status);
    is('posting to it is refused', 404,
      (await post('manager', `/api/chat/${ROOM}`, { body: 'barging in' })).status);
    is('so is adding themselves', 404,
      (await post('manager', `/api/chat/${ROOM}/people`, { user_ids: [people.manager.id] })).status);
    is('and marking it read', 404, (await post('manager', `/api/chat/${ROOM}/read`, {})).status);
    is('and marking it unread', 404, (await post('manager', `/api/chat/${ROOM}/unread`, {})).status);
    is('and reading who is in it', 404, (await get('manager', `/api/chat/${ROOM}/people`)).status);

    // The quiet one. A 404 on the door means nothing if the words are in the
    // list, or if the badge counts them.
    const before = (await get('manager', '/api/chat/unread')).data.unread;
    await post('rep', `/api/chat/${ROOM}`, { body: 'still only the two of us' });
    const after = (await get('manager', '/api/chat/unread')).data.unread;
    is('it does not move an outsider\'s unread badge', before, after);
    const list = await listOf('manager');
    yes('and no part of it is in their list',
      !JSON.stringify(list).includes('only the two of us'));
  }

  console.log('\n=== somebody added later gets it ===');
  {
    const r = await post('rep', `/api/chat/${ROOM}/people`, { user_ids: [people.manager.id] });
    is('they can be added', 200, r.status);
    yes('and then they see it', await sees('manager', ROOM));
    yes('including what was said before they arrived',
      (await get('manager', `/api/chat/${ROOM}`)).data.messages.some(
        (m) => m.body === 'only the two of us'));

    is('and taken out again', 200, (await del('rep', `/api/chat/${ROOM}/people/${people.manager.id}`)).status);
    yes('after which it is gone from their list', !(await sees('manager', ROOM)));
    is('and shut to them again', 404, (await get('manager', `/api/chat/${ROOM}`)).status);
  }

  console.log('\n=== a conversation cannot be left with nobody in it ===');
  {
    const solo = await post('rep', '/api/chat/rooms', { title: `Just me ${Date.now() % 1000}` });
    const id = solo.data.conversation.id;
    made.push(id);
    is('a thread can be made with nobody else in it', 201, solo.status);
    const out = await del('rep', `/api/chat/${id}/people/${people.rep.id}`);
    is('but the last person cannot leave it', 400, out.status);
    yes('and is told why', /only one left/i.test(out.data.error || ''), out.data.error);

    // With somebody else in it, leaving is ordinary.
    await post('rep', `/api/chat/${id}/people`, { user_ids: [people.caller.id] });
    const left = await del('rep', `/api/chat/${id}/people/${people.rep.id}`);
    is('with company, leaving works', 200, left.status);
    yes('and it is gone from their list', !(await sees('rep', id)));
    yes('while the one still in it keeps it', await sees('caller', id));
  }

  console.log('\n=== nobody is removed from the team room ===');
  {
    const team = (await listOf('rep')).find((c) => c.kind === 'room' && c.everyone);
    yes('the team room is marked as everybody\'s', !!team, team && team.title);
    const out = await del('rep', `/api/chat/${team.id}/people/${people.rep.id}`);
    is('taking somebody out of it is refused', 400, out.status);
    yes('everyone still has it', await sees('intake', team.id));
  }

  // ----------------------------------------- what deliberately did not move -
  console.log('\n=== practice threads are still everybody\'s ===');
  {
    const site = await db.one('SELECT id FROM sites WHERE active ORDER BY id LIMIT 1');
    const t = await get('rep', `/api/chat/site/${site.id}`);
    const id = t.data.conversation.id;
    said.push((await post('rep', `/api/chat/${id}`,
      { body: 'what the back line said' })).data.id);
    yes('somebody with nothing to do with it can read it',
      (await get('intake', `/api/chat/${id}`)).status === 200);
    yes('and it is in their list', await sees('intake', id));
  }

  console.log('\n=== direct messages are still only the two of them ===');
  {
    const dm = await get('rep', `/api/chat/with/${people.caller.id}`);
    const id = dm.data.conversation.id;
    said.push((await post('rep', `/api/chat/${id}`, { body: 'between us' })).data.id);
    is('a third person cannot open it', 404, (await get('manager', `/api/chat/${id}`)).status);
    yes('and it is not in their list', !(await sees('manager', id)));
  }

  // ------------------------------------------------- read, and unread again -
  console.log('\n=== keeping a thread unread ===');
  {
    await post('caller', `/api/chat/${ROOM}/read`, {});
    const read = (await listOf('caller')).find((c) => c.id === ROOM);
    is('reading it clears the count', 0, read.unread);
    is('and it is not being kept unread', false, read.kept_unread);

    const r = await post('caller', `/api/chat/${ROOM}/unread`, {});
    is('it can be put back to unread', 200, r.status);
    const back = (await listOf('caller')).find((c) => c.id === ROOM);
    yes('the thread counts as unread again', back.unread > 0, String(back.unread));
    is('and says it was kept that way on purpose', true, back.kept_unread);

    // The thing that makes this hard: markRead only ever moves forward, so a
    // second screen refreshing must not quietly undo the decision.
    const badge = (await get('caller', '/api/chat/unread')).data.unread;
    const again = (await listOf('caller')).find((c) => c.id === ROOM);
    is('a refresh does not clear it', true, again.kept_unread);
    yes('and the badge counts it', badge > 0, String(badge));

    // Opening it is the most direct statement there is that it has been read.
    await post('caller', `/api/chat/${ROOM}/read`, {});
    const done = (await listOf('caller')).find((c) => c.id === ROOM);
    is('opening it clears the decision', false, done.kept_unread);
    is('and the count with it', 0, done.unread);
  }

  console.log('\n=== what unread refuses ===');
  {
    const solo = await post('manager', '/api/chat/rooms', { title: `Nobody said anything ${Date.now() % 1000}` });
    made.push(solo.data.conversation.id);
    const r = await post('manager', `/api/chat/${solo.data.conversation.id}/unread`, {});
    is('a thread with nothing from anybody else', 400, r.status);
    yes('and says why', /nothing to come back to/i.test(r.data.error || ''), r.data.error);

    is('a conversation that is not there', 404,
      (await post('rep', '/api/chat/99999999/unread', {})).status);
  }

  console.log('\n=== naming one ===');
  {
    is('a group needs a name', 400, (await post('rep', '/api/chat/rooms', { title: '   ' })).status);
    const long = await post('rep', '/api/chat/rooms', { title: 'x'.repeat(200) });
    is('a very long name is trimmed rather than refused', 201, long.status);
    made.push(long.data.conversation.id);
    yes('to something that fits a row', long.data.conversation.title.length <= 80,
      String(long.data.conversation.title.length));
  }

  // Leave the list as it was found. A stray room turns up in somebody else's
  // assertions three suites away, and so does a stray message: the practice
  // thread and the direct message used above already existed, so deleting the
  // conversation is not an option and the lines have to go individually. This
  // is not hypothetical — "what the back line said" failed an assertion in
  // test/chat-browser.js the first time this suite ran inside the full run.
  if (made.length) {
    await db.query('DELETE FROM conversations WHERE id = ANY($1::int[])', [made]);
  }
  if (said.length) {
    await db.query('DELETE FROM messages WHERE id = ANY($1::int[])',
      [said.filter((n) => Number.isInteger(n))]);
  }

  console.log(`\npassed ${PASS}   failed ${FAIL}`);
  await db.pool.end();
  process.exit(FAIL ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  try { await db.pool.end(); } catch { /* already closed */ }
  process.exit(1);
});
