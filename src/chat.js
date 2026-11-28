// Talking about a practice, where the practice is.
//
// Three things this has to get right, and they are the three things that make
// a work chat worth opening:
//
// The thread belongs to the practice, not to the people in it. A rep who
// starts next spring opens Allergy & Asthma and reads what the caller found
// out about the back line in 2026. That is the whole reason this is in the
// app rather than in anybody's text messages.
//
// A practice thread is everybody's; a group thread is the people in it.
// There are three kinds, and the difference matters:
//
//   site   the thread belongs to the practice, and everyone can read it —
//          see above. This is the one that makes the app worth opening.
//   room   either the team-wide room, which everybody is in, or a group
//          somebody made and put people in. A group is visible to its
//          members and to nobody else.
//   dm     the two people in it. No exceptions, manager included.
//
// Membership used to decide only who got a notification, which made adding
// somebody a gesture rather than a permission — and a screen that lets you
// choose who is in a conversation says, as plainly as a screen can, that the
// people you did not choose cannot see it.
//
// It is quiet by default. A notice goes to the people already in a thread —
// the ones who have said something in it — and to anybody named with an @.
// Not to everybody with an account, because a chat that buzzes six phones
// every time somebody says "thanks" is a chat people turn off.
//
// NO PATIENTS. Not a name, not a date of birth, not a member number, not a
// diagnosis. This is the one box in the app a person could type anything
// into, which is exactly why it says so under the box, and why nothing here
// is ever quoted into a notification body that leaves the app.

const db = require('./db');

const MAX_BODY = 2000;
// A message can be taken back for as long as it takes to notice the mistake,
// and no longer: after this it is part of what the practice's thread says.
const UNSEND_MINUTES = 15;

const text = (v) => {
  const s = String(v == null ? '' : v).trim();
  return s ? s.slice(0, MAX_BODY) : null;
};

/**
 * The general room everybody is in, made if it is not there.
 *
 * The migration seeds it, but a full data reset takes the sites with it and
 * anything could take the row, and an app whose messages screen opens on nothing
 * at all looks broken rather than empty. One cheap query makes that
 * impossible.
 */
async function room() {
  // `everyone`, not just any room. Once groups existed, "the oldest room" was
  // no longer the same thing as "the team room": make a group before anybody
  // has opened messages on a fresh database and the group becomes the team
  // room, which would hand the whole company a conversation meant for three
  // people.
  const found = await db.one(
    `SELECT * FROM conversations WHERE kind = 'room' AND everyone ORDER BY id LIMIT 1`
  );
  if (found) return found;
  // And it is created marked. Without this the recreated row defaults to
  // everyone = FALSE, VISIBLE_SQL hides it from a membership it does not
  // have, and the team room exists but nobody can see it — which is what
  // happened the first time a reset ran after group threads were added.
  await db.query(
    `INSERT INTO conversations (kind, title, everyone) SELECT 'room', 'Everyone', TRUE
      WHERE NOT EXISTS (SELECT 1 FROM conversations WHERE kind = 'room' AND everyone)`
  );
  return db.one(
    `SELECT * FROM conversations WHERE kind = 'room' AND everyone ORDER BY id LIMIT 1`);
}

/**
 * The thread for one practice, made the first time anybody says anything
 * about it.
 *
 * Two people opening the same practice at the same moment must land in the
 * same conversation, so the insert leans on the unique index rather than on
 * checking first.
 */
async function forSite(siteId, userId) {
  const site = await db.one('SELECT id, name FROM sites WHERE id = $1', [siteId]);
  if (!site) return null;
  await db.query(
    `INSERT INTO conversations (kind, site_id, created_by) VALUES ('site', $1, $2)
     ON CONFLICT (site_id) WHERE site_id IS NOT NULL DO NOTHING`,
    [siteId, userId || null]
  );
  return db.one(
    `SELECT c.*, s.name AS site_name, s.city
       FROM conversations c JOIN sites s ON s.id = c.site_id
      WHERE c.site_id = $1`,
    [siteId]
  );
}

/**
 * The thread between two people, made the first time either of them writes.
 *
 * The pair is the key, in id order, so whichever of them opens it first they
 * both land in the same row. Messaging yourself is not a feature.
 */
async function dmWith(meId, themId) {
  const a = Math.min(Number(meId), Number(themId));
  const b = Math.max(Number(meId), Number(themId));
  if (!a || !b || a === b) return null;
  const otherId = Number(meId) === a ? b : a;
  const them = await db.one('SELECT id FROM users WHERE id = $1 AND active', [otherId]);
  if (!them) return null;
  const key = `${a}:${b}`;
  await db.query(
    `INSERT INTO conversations (kind, dm_a, dm_b, dm_key, created_by)
     VALUES ('dm', $1, $2, $3, $4)
     ON CONFLICT (dm_key) WHERE dm_key IS NOT NULL DO NOTHING`,
    [a, b, key, meId]
  );
  return db.one('SELECT * FROM conversations WHERE dm_key = $1', [key]);
}

/**
 * May this person read this conversation?
 *
 * Practice threads and the room are open to everybody with an account — see
 * the note at the top of this file. A thread between two people is not: it is
 * the one place in this app where "everybody can see everything" would be
 * wrong, and a manager is not an exception.
 */
function canSee(conversation, userId) {
  const c = conversation;
  if (!c) return false;

  // A thread between two people is theirs. The one place in this app where
  // "everybody can see everything" would be wrong, and a manager is not an
  // exception.
  if (c.kind === 'dm') {
    return Number(c.dm_a) === Number(userId) || Number(c.dm_b) === Number(userId);
  }

  // A practice thread belongs to the practice rather than to anybody in it:
  // a rep starting next spring opens it and reads what a caller worked out
  // about the back line last year, which is the whole reason it is here.
  if (c.kind === 'site') return true;

  // Rooms. The team-wide one is everybody's; any other is for the people in
  // it, which is what being added to it now means.
  //
  // `i_am_in` is computed by whichever query loaded the row. A row fetched
  // without it is treated as not-a-member rather than as a member, because
  // the failure that hides a conversation from somebody entitled to it is a
  // complaint, and the one that shows it to somebody else is a breach.
  if (c.everyone) return true;
  return c.i_am_in === true;
}

/**
 * The SQL half of canSee, for the queries that cannot load a row first.
 *
 * Kept next to canSee so the two are read together and changed together: a
 * list that shows a conversation the opener refuses, or hides one it allows,
 * is a worse bug than either rule being wrong on its own. $1 is the person.
 */
const VISIBLE_SQL = `(
     c.kind = 'site'
  OR (c.kind = 'room' AND (c.everyone
        OR EXISTS (SELECT 1 FROM conversation_people p
                    WHERE p.conversation_id = c.id AND p.user_id = $1)))
  OR (c.kind = 'dm' AND (c.dm_a = $1 OR c.dm_b = $1))
)`;

/** Everyone else with an account, for picking somebody to write to. */
async function people(meId) {
  return db.many(
    `SELECT id, name, role FROM users WHERE active AND id <> $1 ORDER BY name`,
    [meId]
  );
}

/**
 * Every conversation with anything in it, plus the general room, newest
 * first, with how much of each this person has not read.
 *
 * Empty site threads are left out: two hundred and forty practices with
 * nothing said about them is a list nobody scrolls.
 */
async function conversations(userId, { limit = 50 } = {}) {
  await room();     // there is always somewhere to talk
  return db.many(
    `SELECT c.id, c.kind, c.title, c.site_id, c.last_message_at, c.everyone,
            s.name AS site_name, s.city,
            -- a thread between two people is named after the other one
            other.name                      AS with_name,
            other.role                      AS with_role,
            other.id                        AS with_id,
            COALESCE(m.body, '')            AS last_body,
            u.name                          AS last_by,
            (SELECT count(*)::int FROM messages x
              WHERE x.conversation_id = c.id
                -- A deliberate "mark unread" wins over the read marker: it is
                -- the more recent statement of what the person wants, and the
                -- marker is the thing they were overruling.
                AND x.id >= COALESCE(r.unread_from, COALESCE(r.last_read_id, 0) + 1)
                AND x.user_id <> $1
                AND x.deleted_at IS NULL)   AS unread,
            (r.unread_from IS NOT NULL)     AS kept_unread
       FROM conversations c
       LEFT JOIN sites s ON s.id = c.site_id
       LEFT JOIN users other ON other.id = CASE
         WHEN c.kind <> 'dm' THEN NULL
         WHEN c.dm_a = $1 THEN c.dm_b ELSE c.dm_a END
       LEFT JOIN message_reads r ON r.conversation_id = c.id AND r.user_id = $1
       LEFT JOIN LATERAL (
         SELECT body, user_id FROM messages
          WHERE conversation_id = c.id AND deleted_at IS NULL
          ORDER BY id DESC LIMIT 1
       ) m ON TRUE
       LEFT JOIN users u ON u.id = m.user_id
      -- A conversation somebody is not in is not in their list, and a list
      -- is the one place a leak is silent: no error, just a line of somebody
      -- else's words under a name.
      WHERE ${VISIBLE_SQL}
        AND (c.kind = 'room' OR c.last_message_at IS NOT NULL)
      ORDER BY c.last_message_at DESC NULLS LAST, c.id
      LIMIT $2`,
    [userId, Math.max(1, Math.min(200, Number(limit) || 50))]
  );
}

/** Everything this person has not read, across every thread. */
async function unreadCount(userId) {
  const row = await db.one(
    `SELECT count(*)::int AS n
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN message_reads r ON r.conversation_id = c.id AND r.user_id = $1
      WHERE m.user_id <> $1 AND m.deleted_at IS NULL
        AND m.id >= COALESCE(r.unread_from, COALESCE(r.last_read_id, 0) + 1)
        AND ${VISIBLE_SQL}`,
    [userId]
  );
  return row ? row.n : 0;
}

/** A page of a thread, oldest last, newest first out of the database. */
async function messages(conversationId, { before = null, limit = 50 } = {}) {
  const n = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = await db.many(
    `SELECT m.id, m.conversation_id, m.user_id, m.created_at, m.deleted_at,
            CASE WHEN m.deleted_at IS NULL THEN m.body ELSE NULL END AS body,
            u.name AS author, u.role AS author_role
       FROM messages m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.conversation_id = $1
        AND ($2::int IS NULL OR m.id < $2)
      ORDER BY m.id DESC LIMIT $3`,
    [conversationId, before == null ? null : Number(before), n]
  );
  return rows.reverse();
}

/**
 * Who should hear about a new message: everybody who has already said
 * something in this thread, plus anybody named with an @, minus the sender.
 *
 * A name is matched on its first word so "@dana" finds Dana Reyes, which is
 * how people actually type it.
 */
async function audience(conversationId, body, senderId, conversation = null) {
  // A thread between two people has exactly one audience, and it does not
  // depend on whether they have answered yet: the first message in a new one
  // must reach them, or a direct message is a message into a drawer.
  if (conversation && conversation.kind === 'dm') {
    const them = Number(conversation.dm_a) === Number(senderId)
      ? conversation.dm_b : conversation.dm_a;
    return them ? [Number(them)] : [];
  }
  const posted = await db.many(
    `SELECT DISTINCT user_id FROM messages
      WHERE conversation_id = $1 AND user_id IS NOT NULL AND user_id <> $2`,
    [conversationId, senderId]
  );
  const ids = new Set(posted.map((r) => r.user_id));

  // …and anybody who has been brought into this conversation by name. Being
  // in it is not the same as having spoken in it: somebody added this morning
  // has said nothing yet, and they are exactly the person who needs telling.
  const brought = await db.many(
    `SELECT cp.user_id FROM conversation_people cp
       JOIN users u ON u.id = cp.user_id
      WHERE cp.conversation_id = $1 AND cp.user_id <> $2
        AND u.active AND u.removed_at IS NULL`,
    [conversationId, senderId]
  );
  for (const r of brought) ids.add(r.user_id);

  const handles = String(body || '').match(/@([a-z0-9_.-]{2,40})/gi) || [];
  if (handles.length) {
    const wanted = handles.map((h) => h.slice(1).toLowerCase());
    const people = await db.many(
      `SELECT id, name, email FROM users WHERE active AND id <> $1`, [senderId]
    );
    for (const p of people) {
      const first = String(p.name || '').trim().split(/\s+/)[0].toLowerCase();
      const handle = String(p.email || '').split('@')[0].toLowerCase();
      if (wanted.includes(first) || wanted.includes(handle)) ids.add(p.id);
    }
  }
  return [...ids];
}

/**
 * Who is in a conversation: the people brought into it by name, plus anybody
 * who has spoken. Not a permission list — everyone can read every thread —
 * just who this one is expected to involve.
 */
async function peopleIn(conversationId) {
  return db.many(
    `SELECT u.id, u.name, u.role,
            (cp.user_id IS NOT NULL) AS added,
            EXISTS (SELECT 1 FROM messages m
                     WHERE m.conversation_id = $1 AND m.user_id = u.id) AS spoke
       FROM users u
       LEFT JOIN conversation_people cp
              ON cp.conversation_id = $1 AND cp.user_id = u.id
      WHERE u.active AND u.removed_at IS NULL
        AND (cp.user_id IS NOT NULL
             OR EXISTS (SELECT 1 FROM messages m
                         WHERE m.conversation_id = $1 AND m.user_id = u.id))
      ORDER BY u.name`,
    [conversationId]
  );
}

/** Bring somebody in. Idempotent: adding them twice is adding them once. */
async function addPerson(conversationId, userId, byId) {
  await db.query(
    `INSERT INTO conversation_people (conversation_id, user_id, added_by)
     VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
    [conversationId, userId, byId]
  );
}

/**
 * Take somebody out of it.
 *
 * On a practice thread this only stops them being told about it — they can
 * still read it, because everybody can. On a group thread it is the whole
 * thing: they lose the conversation. Removing the last person from a group
 * thread would leave a row nobody can ever open again, so the caller checks
 * for that; here it is just the delete.
 */
async function removePerson(conversationId, userId) {
  await db.query(
    'DELETE FROM conversation_people WHERE conversation_id = $1 AND user_id = $2',
    [conversationId, userId]
  );
}

/**
 * A group conversation: a named thread for the people put in it.
 *
 * The third kind of room, and the one that makes being added to something
 * mean anything. Until now a room was either the team-wide one or nothing —
 * there was no way to make another, and membership decided only who got a
 * notification. A thread you name and choose people for, that the people you
 * did not choose cannot see, is what "conversations they were added to"
 * describes.
 *
 * The creator is in it from the start, which is not a courtesy: a room its
 * own creator cannot see is a row nobody can open.
 */
async function createRoom(title, creatorId, userIds = []) {
  const name = text(title);
  if (!name) return null;
  return db.tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO conversations (kind, title, created_by, everyone)
       VALUES ('room', $1, $2, FALSE) RETURNING *`,
      [name.slice(0, 80), creatorId]
    );
    const c = rows[0];
    const ids = [...new Set([Number(creatorId), ...userIds.map(Number)])]
      .filter((n) => Number.isInteger(n) && n > 0);
    for (const id of ids) {
      await client.query(
        `INSERT INTO conversation_people (conversation_id, user_id, added_by)
         VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [c.id, id, creatorId]
      );
    }
    return c;
  });
}

/** How many people are in a room — the guard against emptying one. */
async function memberCount(conversationId) {
  const r = await db.one(
    'SELECT count(*)::int AS n FROM conversation_people WHERE conversation_id = $1',
    [conversationId]
  );
  return r ? r.n : 0;
}

/** Say something. Returns the stored message with its author's name. */
async function send(conversationId, userId, body) {
  const clean = text(body);
  if (!clean) return null;
  return db.tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO messages (conversation_id, user_id, body) VALUES ($1,$2,$3)
       RETURNING id, conversation_id, user_id, body, created_at`,
      [conversationId, userId, clean]
    );
    await client.query(
      'UPDATE conversations SET last_message_at = now() WHERE id = $1', [conversationId]
    );
    // Reading your own message is not a thing anybody should have to do.
    await client.query(
      `INSERT INTO message_reads (conversation_id, user_id, last_read_id, updated_at)
       VALUES ($1,$2,$3, now())
       ON CONFLICT (conversation_id, user_id)
       DO UPDATE SET last_read_id = GREATEST(message_reads.last_read_id, EXCLUDED.last_read_id),
                     updated_at = now()`,
      [conversationId, userId, rows[0].id]
    );
    return rows[0];
  });
}

/** Take one back. Only your own, and only while it is still a mistake. */
async function unsend(messageId, user) {
  const m = await db.one(
    `SELECT id, user_id, deleted_at,
            (created_at > now() - ($2 || ' minutes')::interval) AS recent
       FROM messages WHERE id = $1`,
    [messageId, String(UNSEND_MINUTES)]
  );
  if (!m) return { error: { status: 404, message: 'No such message.' } };
  if (m.deleted_at) return { ok: true, already: true };
  // A manager can take down anything; everybody else, their own and only for
  // a quarter of an hour.
  const mine = Number(m.user_id) === Number(user.id);
  const boss = user.role === 'manager' || user.role === 'owner';
  if (!mine && !boss) {
    return { error: { status: 403, message: 'You can only take back your own messages.' } };
  }
  if (mine && !boss && !m.recent) {
    return {
      error: {
        status: 409,
        message: `That message is more than ${UNSEND_MINUTES} minutes old. `
          + 'Say so in the thread instead.',
      },
    };
  }
  await db.query(
    `UPDATE messages SET body = '', deleted_at = now(), deleted_by = $2 WHERE id = $1`,
    [messageId, user.id]
  );
  return { ok: true };
}

/** Mark a thread read up to its newest message. */
async function markRead(conversationId, userId, upTo = null) {
  const top = upTo == null
    ? (await db.one(
      'SELECT COALESCE(max(id), 0) AS id FROM messages WHERE conversation_id = $1',
      [conversationId]
    )).id
    : Number(upTo);
  await db.query(
    // GREATEST, so two screens open at once cannot undo each other: the one
    // that refreshes a second later must not drag the marker backwards over
    // messages the person has in fact seen.
    //
    // Reading the thread also clears a deliberate "mark unread" — opening it
    // is the most direct possible statement that it has been read now.
    `INSERT INTO message_reads (conversation_id, user_id, last_read_id, unread_from, updated_at)
     VALUES ($1,$2,$3, NULL, now())
     ON CONFLICT (conversation_id, user_id)
     DO UPDATE SET last_read_id = GREATEST(message_reads.last_read_id, EXCLUDED.last_read_id),
                   unread_from = NULL,
                   updated_at = now()`,
    [conversationId, userId, top]
  );
  return { last_read_id: top };
}

/**
 * Put a conversation back to unread.
 *
 * "I will deal with this later" needs somewhere to live, and the only place
 * it can live is the thing you are already looking at. Without it the only
 * way to keep a thread in front of you is to not open it, which means not
 * knowing what it says.
 *
 * This cannot be done by moving `last_read_id` back, because markRead uses
 * GREATEST on purpose and the next refresh of any other open screen would
 * quietly drag it forward again. So the intent is recorded on its own:
 * `unread_from` says "treat this as unread from here", and anything that
 * genuinely reads the thread clears it.
 *
 * `from` is the message to be unread from — the default is the last one
 * somebody else said, which is what a person means by "mark this unread".
 * Returns null when there is nothing of anybody else's to be unread about.
 */
async function markUnread(conversationId, userId, from = null) {
  const at = from == null
    ? (await db.one(
      `SELECT COALESCE(max(id), 0) AS id FROM messages
        WHERE conversation_id = $1 AND user_id <> $2 AND deleted_at IS NULL`,
      [conversationId, userId]
    )).id
    : Number(from);
  if (!at) return null;
  await db.query(
    // $3 is the message to be unread FROM; $4 is the one before it, which is
    // the last one that still counts as read. Two parameters rather than one
    // piece of arithmetic in the SQL, because getting those confused reads as
    // an off-by-one and behaves as a thread that will not come back.
    `INSERT INTO message_reads (conversation_id, user_id, last_read_id, unread_from, updated_at)
     VALUES ($1,$2,$4,$3, now())
     ON CONFLICT (conversation_id, user_id)
     DO UPDATE SET unread_from = EXCLUDED.unread_from,
                   -- The marker goes back with it, or the count would still
                   -- read zero and the flag would be a flag about nothing.
                   last_read_id = LEAST(message_reads.last_read_id, EXCLUDED.last_read_id),
                   updated_at = now()`,
    [conversationId, userId, at, Math.max(0, at - 1)]
  );
  return { unread_from: at };
}

module.exports = {
  MAX_BODY, UNSEND_MINUTES,
  room, forSite, dmWith, canSee, people, createRoom, memberCount,
  conversations, unreadCount, messages, audience, send, unsend, markRead, markUnread,
  peopleIn, addPerson, removePerson,
};
