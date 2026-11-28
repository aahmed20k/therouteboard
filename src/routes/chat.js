// Messages.
//
//   GET    /api/chat                     every thread with something in it
//   GET    /api/chat/unread              one number, for the nav badge
//   GET    /api/chat/site/:id            the thread for a practice (made on demand)
//   GET    /api/chat/:id                 one thread and its messages
//   POST   /api/chat/:id                 say something
//   POST   /api/chat/:id/read            mark it read
//   DELETE /api/chat/messages/:id        take one back
//
// Everyone with an account can read and write every thread — see the note at
// the top of src/chat.js for why there is no membership model.

const express = require('express');
const db = require('../db');
const auth = require('../auth');
const { guardIds } = require('../params');
const chat = require('../chat');
const nophi = require('../nophi');
const notify = require('../notify');

const router = express.Router();
guardIds(router);
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const { requireAuth, requirePermission } = auth;

const need = requirePermission('chat');

// One conversation, with whatever gives it its name: a practice for a site
// thread, the other person for a direct one.
async function load(id, meId) {
  return db.one(
    `SELECT c.*, s.name AS site_name, s.city,
            other.name AS with_name, other.role AS with_role, other.id AS with_id,
            -- Whether this person is in it. Read here rather than in a second
            -- query so canSee can stay a plain function of the row, which is
            -- what lets every caller use it without thinking about ordering.
            EXISTS (SELECT 1 FROM conversation_people p
                     WHERE p.conversation_id = c.id AND p.user_id = $2) AS i_am_in
       FROM conversations c
       LEFT JOIN sites s ON s.id = c.site_id
       LEFT JOIN users other ON other.id = CASE
         WHEN c.kind <> 'dm' THEN NULL
         WHEN c.dm_a = $2 THEN c.dm_b ELSE c.dm_a END
      WHERE c.id = $1`,
    [id, meId || null]
  );
}

// A practice thread and the team-wide room are everybody's. A group thread
// belongs to the people in it and a direct message to the two in it — and a
// 404 rather than a 403 for both, because whether a conversation exists at
// all is not something an outsider has any business learning from an error
// message.
function mine(c, req, res) {
  if (chat.canSee(c, req.user.id)) return true;
  res.status(404).json({ error: 'No such conversation.' });
  return false;
}

router.get('/chat', requireAuth, need, wrap(async (req, res) => {
  res.json({
    conversations: await chat.conversations(req.user.id),
    unread: await chat.unreadCount(req.user.id),
  });
}));

router.get('/chat/unread', requireAuth, need, wrap(async (req, res) => {
  res.json({ unread: await chat.unreadCount(req.user.id) });
}));

// Who there is to write to. Everybody with an account, which at this size is
// a list you can read in one go rather than a search box.
router.get('/chat/people', requireAuth, need, wrap(async (req, res) => {
  res.json(await chat.people(req.user.id));
}));

// The thread with one person, made on demand like a practice's.
router.get('/chat/with/:id', requireAuth, need, wrap(async (req, res) => {
  const c = await chat.dmWith(req.user.id, Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'No such person.' });
  return res.json({
    conversation: await load(c.id, req.user.id),
    messages: await chat.messages(c.id, { limit: Number(req.query.limit) || 50 }),
  });
}));

// The thread for a practice. Created here rather than on the first message,
// so opening it from the practice card lands somewhere real.
router.get('/chat/site/:id', requireAuth, need, wrap(async (req, res) => {
  const c = await chat.forSite(Number(req.params.id), req.user.id);
  if (!c) return res.status(404).json({ error: 'No such site.' });
  res.json({
    conversation: c,
    messages: await chat.messages(c.id, { limit: Number(req.query.limit) || 50 }),
  });
}));

router.get('/chat/:id', requireAuth, need, wrap(async (req, res) => {
  const c = await load(Number(req.params.id), req.user.id);
  if (!c) return res.status(404).json({ error: 'No such conversation.' });
  if (!mine(c, req, res)) return undefined;
  return res.json({
    conversation: c,
    // Who is in it, so the thread can say so. A direct message is already two
    // named people and needs no list.
    people: c.kind === 'dm' ? [] : await chat.peopleIn(c.id),
    messages: await chat.messages(c.id, {
      before: req.query.before || null,
      limit: Number(req.query.limit) || 50,
    }),
  });
}));

// A group conversation: a named thread for the people put in it, and nobody
// else. The creator is in it from the start — a room its own creator cannot
// see is a row nobody can open.
router.post('/chat/rooms', requireAuth, need, wrap(async (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim();
  if (!title) return res.status(400).json({ error: 'Give the conversation a name.' });

  const ids = Array.isArray(b.user_ids) ? b.user_ids : [];
  const clean = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
    .filter((n) => n !== req.user.id)
    .slice(0, 50);
  const real = await db.many(
    `SELECT id, name FROM users
      WHERE id = ANY($1::int[]) AND active AND removed_at IS NULL`, [clean]);

  const c = await chat.createRoom(title, req.user.id, real.map((u) => u.id));
  if (!c) return res.status(400).json({ error: 'Give the conversation a name.' });

  // Told once, now, rather than left to find out when somebody next happens
  // to say something in a thread they cannot see until they look.
  for (const u of real) {
    await notify.chatAdded({
      userId: u.id, actorId: req.user.id, conversationId: c.id, title: c.title,
    }).catch(() => {});
  }
  console.log(`room ${c.id} "${c.title}" created by ${req.user.email} with ${real.length} other(s)`);
  return res.status(201).json({ conversation: c, people: await chat.peopleIn(c.id) });
}));

// Bring somebody into a conversation, or take them out of it.
//
// On a practice thread this decides who gets told when something is said:
// everyone can read it either way, which is the point of keeping it on the
// practice. On a group thread it decides who can read it at all.
router.post('/chat/:id/people', requireAuth, need, wrap(async (req, res) => {
  const c = await load(Number(req.params.id), req.user.id);
  if (!c) return res.status(404).json({ error: 'No such conversation.' });
  if (!mine(c, req, res)) return undefined;
  if (c.kind === 'dm') {
    return res.status(400).json({ error: 'A direct message is already just the two of you.' });
  }
  const ids = Array.isArray(req.body?.user_ids) ? req.body.user_ids : [];
  const clean = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
    .slice(0, 50);
  if (!clean.length) return res.status(400).json({ error: 'Nobody was named.' });
  const real = await db.many(
    `SELECT id, name FROM users
      WHERE id = ANY($1::int[]) AND active AND removed_at IS NULL`, [clean]);
  for (const u of real) await chat.addPerson(c.id, u.id, req.user.id);

  // Tell them once, now, rather than leaving them to find out when somebody
  // next happens to say something.
  for (const u of real) {
    if (u.id === req.user.id) continue;
    await notify.chatAdded({
      userId: u.id,
      actorId: req.user.id,
      conversationId: c.id,
      title: c.site_name || 'the team room',
    }).catch(() => {});
  }
  return res.json({ people: await chat.peopleIn(c.id) });
}));

router.delete('/chat/:id/people/:userId', requireAuth, need, wrap(async (req, res) => {
  const c = await load(Number(req.params.id), req.user.id);
  if (!c) return res.status(404).json({ error: 'No such conversation.' });
  if (!mine(c, req, res)) return undefined;
  const who = Number(req.params.userId);

  // On a group thread, taking the last person out leaves a conversation
  // nobody can ever open again — not even to read what is in it. Somebody
  // leaving a thread they are the last one in is the ordinary way that
  // happens, so it is refused rather than silently orphaning the row.
  if (c.kind === 'room' && !c.everyone && await chat.memberCount(c.id) <= 1) {
    return res.status(400).json({
      error: who === req.user.id
        ? 'You are the only one left in this conversation. Add somebody before you leave it.'
        : 'That is the last person in this conversation.',
    });
  }
  // Nobody is removed from the team-wide room: it is the one thread that is
  // everybody's, and being taken out of it is not a thing that should happen
  // to somebody by accident.
  if (c.kind === 'room' && c.everyone) {
    return res.status(400).json({ error: 'Everybody is in the team room.' });
  }

  await chat.removePerson(c.id, who);
  // Leaving means it is gone from your own list, so there is nothing left to
  // hand back about it.
  if (who === req.user.id && c.kind === 'room') return res.json({ left: true });
  return res.json({ people: await chat.peopleIn(c.id) });
}));

router.post('/chat/:id', requireAuth, need, wrap(async (req, res) => {
  const c = await load(Number(req.params.id), req.user.id);
  if (!c) return res.status(404).json({ error: 'No such conversation.' });
  if (!mine(c, req, res)) return undefined;
  const body = String((req.body || {}).body || '');
  if (!body.trim()) return res.status(400).json({ error: 'Nothing to send.' });
  if (body.length > chat.MAX_BODY) {
    return res.status(400).json({
      error: `A message can be up to ${chat.MAX_BODY} characters.`,
    });
  }
  // The rule under the box, enforced at the box. A chat is the easiest place
  // in the app to paste a line off a fax without thinking about it.
  {
    const hit = nophi.check(body);
    if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });
  }

  // Who to tell is worked out before the send, so the sender's own message
  // does not put them in their own audience.
  const tell = await chat.audience(c.id, body, req.user.id, c);
  const saved = await chat.send(c.id, req.user.id, body);

  const where = c.kind === 'site' ? c.site_name
    : c.kind === 'dm' ? 'you' : c.title;
  await notify.messageSent({
    userIds: tell,
    actorId: req.user.id,
    author: req.user.name,
    where,
    conversationId: c.id,
    // The words themselves, trimmed. A thread about a practice is about a
    // practice — the rule against patient details is on the screen, and this
    // is the one place a message leaves the app, so it is kept short.
    preview: body.trim().slice(0, 120),
  });

  return res.status(201).json({ ...saved, author: req.user.name, author_role: req.user.role });
}));

router.post('/chat/:id/read', requireAuth, need, wrap(async (req, res) => {
  const c = await load(Number(req.params.id), req.user.id);
  if (!c) return res.status(404).json({ error: 'No such conversation.' });
  if (!mine(c, req, res)) return undefined;
  return res.json(await chat.markRead(c.id, req.user.id, (req.body || {}).up_to));
}));

// Put it back to unread. "I will deal with this later" needs somewhere to
// live, and without this the only way to keep a thread in front of you is to
// not open it — which means not knowing what it says.
router.post('/chat/:id/unread', requireAuth, need, wrap(async (req, res) => {
  const c = await load(Number(req.params.id), req.user.id);
  if (!c) return res.status(404).json({ error: 'No such conversation.' });
  if (!mine(c, req, res)) return undefined;
  const r = await chat.markUnread(c.id, req.user.id, (req.body || {}).from);
  if (!r) {
    return res.status(400).json({
      error: 'Nothing here was said by anybody else, so there is nothing to come back to.',
    });
  }
  return res.json(r);
}));

router.delete('/chat/messages/:id', requireAuth, need, wrap(async (req, res) => {
  const r = await chat.unsend(Number(req.params.id), req.user);
  if (r.error) return res.status(r.error.status).json({ error: r.error.message });
  res.json({ ok: true });
}));

module.exports = router;
