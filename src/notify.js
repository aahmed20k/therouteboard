// Telling someone work has been handed to them.
//
// Three rules, all of them learned from notification systems that became
// noise and got ignored:
//
// Only when somebody else did it. A rep who builds their own route does not
// need telling they built it. Every function here takes the actor and drops
// the notice when the actor is the recipient.
//
// Never let it fail the thing it is reporting. A route that was built and
// assigned is built and assigned whether or not the notice was written, so
// these never throw into the request that called them. A manager should not
// see "something went wrong" because a notification insert hit a deadlock.
//
// Keep the retention short. A notice is a nudge about work in front of you,
// not a record — the plan, the queue and the call log are the record. Read
// notices older than a fortnight are swept.
//
// Two places a notice goes, and the row is the one that counts. The row is
// what the bell reads, and writing it is the whole job; the push message that
// makes a phone buzz is a best-effort copy sent afterwards and never waited
// on. A phone that is off, a subscription that has expired, Google having a
// bad minute — none of those may cost anyone their notice. See src/push.js.

const db = require('./db');
const { words: W } = require('./terms');
// Named webpush, not push: push() below is this module's own
// "write a notice" function and the two must not collide.
const webpush = require('./push');

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_DAYS = Number(process.env.NOTIFICATION_DAYS || 30);
let timer = null;

/**
 * Write one notice. Never throws.
 * @param {{user_id:number, actor_id?:number, kind:string, title:string,
 *          body?:string, link?:string}} n
 */
async function push(n) {
  if (!n || !n.user_id) return null;
  // Your own action is not news to you.
  if (n.actor_id != null && Number(n.actor_id) === Number(n.user_id)) return null;
  try {
    // Somebody who has left the company gets nothing. Checked here rather
    // than at every call site: there are a dozen of those and they all know
    // a user id, not whether that person still works here. The insert does
    // the check itself so there is no window between asking and writing.
    const row = await db.one(
      `INSERT INTO notifications (user_id, actor_id, kind, title, body, link)
       SELECT $1,$2,$3,$4,$5,$6 WHERE EXISTS (
         SELECT 1 FROM users WHERE id = $1 AND active
       ) RETURNING id`,
      [n.user_id, n.actor_id || null, n.kind, n.title, n.body || null, n.link || null]
    );
    if (!row) return null;
    // Deliberately not awaited. The notice is stored; whether a phone buzzes
    // is a separate question, and it involves an HTTPS round trip to Google or
    // Apple that a manager pressing "assign" has no reason to wait for.
    // fanout() swallows everything, so the catch here is belt and braces.
    webpush.fanout(n).catch(() => {});
    return row ? row.id : null;
  } catch (e) {
    console.error(`notification not written (${n.kind} for user ${n.user_id}): ${e.message}`);
    return null;
  }
}

// --- the three things that get handed over ----------------------------------

function routeAssigned({ userId, actorId, date, zone, stops }) {
  return push({
    user_id: userId,
    actor_id: actorId,
    kind: 'route',
    title: `You have a route for ${date}`,
    body: `${stops} stop${stops === 1 ? '' : 's'}${zone ? ` in ${zone}` : ''}.`,
    link: `/route?date=${date}`,
  });
}

function stopsAdded({ userId, actorId, date, added }) {
  return push({
    user_id: userId,
    actor_id: actorId,
    kind: 'stops',
    title: `${added} stop${added === 1 ? '' : 's'} added to your route`,
    body: `For ${date}. Worth a look before you set off.`,
    link: `/route?date=${date}`,
  });
}

/**
 * Tomorrow, the afternoon before.
 *
 * The one notification a rep actually wants: what the morning looks like
 * while there is still an afternoon to do something about it. A booked visit
 * at half nine forty minutes away is a different alarm clock from five
 * walk-ins round the corner, and finding that out at eight the next morning
 * is finding it out too late.
 *
 * Only sent when there is a route. A nightly "you have nothing tomorrow" is
 * a message people turn off, and taking the rest with it.
 */
function tomorrowsRoute({ userId, date, stops, booked, firstAt, cluster }) {
  const bits = [
    `${stops} stop${stops === 1 ? '' : 's'}${cluster ? ` in ${cluster}` : ''}`,
    booked ? `${booked} booked` : null,
    firstAt ? `first at ${firstAt}` : null,
  ].filter(Boolean);
  return push({
    user_id: userId,
    kind: 'tomorrow',
    title: 'Tomorrow\'s route',
    body: `${bits.join(' · ')}.`,
    link: `/route?date=${date}`,
  });
}

/**
 * A caller has booked a visit onto somebody's day.
 *
 * The rep did not agree to this and is not in the room when it happens, so
 * the only way they find out is being told. Before bookings landed on routes
 * automatically it did not matter much — a manager put it there and could
 * mention it — but now a practice can appear on tomorrow with an hour
 * attached to it, and the person driving should hear that from the app
 * rather than from the stop list.
 */
function visitBooked({ userId, actorId, name, date, at }) {
  return push({
    user_id: userId,
    actor_id: actorId,
    kind: 'booked',
    title: `${name} booked for ${at}`,
    body: `Added to your route on ${date}.`,
    link: `/route?date=${date}`,
  });
}

/**
 * Somebody has been handed a follow-up by name.
 *
 * The whole point of handing it over is that a different person is doing it,
 * which does not work if that person is never told. Until now a follow-up
 * assigned to somebody appeared in a strip on whichever screen they happened
 * to open next, which could be days.
 */
function followupAssigned({ userId, actorId, count, due, what }) {
  return push({
    user_id: userId,
    actor_id: actorId,
    kind: 'handed',
    title: count === 1 ? 'A follow-up for you' : `${count} follow-ups for you`,
    body: [what, due ? `Wanted by ${due}.` : null].filter(Boolean).join(' ')
      || 'Handed to you by a manager.',
    link: '/dashboard',
  });
}

/**
 * A call back whose hour has come.
 *
 * A caller promises an hour and then works down a queue; the promise is kept
 * by the queue putting the practice back at the top, which it does — but
 * only on the screen, and only if the caller is looking at it. The practice
 * is expecting the phone to ring.
 */
function callbackDue({ userId, count, name }) {
  return push({
    user_id: userId,
    kind: 'callback',
    title: count === 1 ? `Call ${name} back` : `${count} call backs due`,
    body: count === 1 ? 'You said you would ring about now.'
      : 'They are at the top of your queue.',
    link: '/calls',
  });
}

/**
 * A day that ended with stops nobody answered for.
 *
 * The brief asked for "a rep skipping a stop with no reason", which cannot
 * happen: skipping asks for a reason and refuses without one. What does
 * happen is a stop left pending when the day is over — the rep neither went
 * nor said why, and the practice simply did not get visited.
 *
 * That is the one thing in a week somebody has to go and ask about, and it
 * is invisible: it looks like nothing, it quietly carries over, and the
 * practice waits another cycle. Every other outcome explains itself.
 */
function dayLeftUndone({ managerIds, actorId, repName, date, undone, names }) {
  const list = (names || []).slice(0, 3).join(', ');
  return Promise.all((managerIds || []).map((id) => push({
    user_id: id,
    actor_id: actorId,
    kind: 'undone',
    title: `${repName} left ${undone} stop${undone === 1 ? '' : 's'} unanswered`,
    body: `${date}${list ? ` — ${list}` : ''}. Not visited, not skipped.`,
    link: `/review?date=${date}`,
  })));
}

/**
 * Nobody is out tomorrow, and nobody would otherwise have been told.
 *
 * The 5pm route notice only reaches reps who already have a day. When nobody
 * has one, that loop runs over an empty list and the evening passes quietly —
 * so an unassigned Monday looked exactly like an assigned one until three reps
 * opened the app to nothing.
 *
 * Addressed to the people who can fix it, which is managers and the owner, and
 * it names the day rather than saying "tomorrow", because it is read the next
 * morning as often as the night before.
 */
function nobodyOutTomorrow({ managerIds, date, label, reps }) {
  return Promise.all((managerIds || []).map((id) => push({
    user_id: id,
    kind: 'no_routes',
    title: `No routes assigned for ${label}`,
    body: `${reps} rep${reps === 1 ? ' has' : 's have'} nothing to do that day.`
      + ' Assign from the Assign screen.',
    link: `/assign?date=${date}`,
  })));
}

function callsAssigned({ userId, actorId, count, due, note }) {
  return push({
    user_id: userId,
    actor_id: actorId,
    kind: 'calls',
    title: `${count} ${W().office}${count === 1 ? '' : 's'} to call`,
    body: [due ? `By ${due}.` : null, note].filter(Boolean).join(' ') || 'Added to your queue.',
    link: '/calls',
  });
}

/**
 * A referral the person's own visit or call came before has reached an ending.
 *
 * This is the one message in the app that closes the loop for whoever is out
 * driving: they spend a morning at practices and hear nothing back for weeks.
 * It names the practice and says what happened to that one referral.
 *
 * What it deliberately does not do is count. "Three referrals from your
 * visits this month" is a per-person referral tally, and a tally is the thing
 * the Anti-Kickback note in src/attribution.js exists to keep out of this
 * app — once it exists somebody will want to pay against it.
 */
function referralMoved({ userId, actorId, status, siteName, therapy }) {
  const good = status === 'started';
  return push({
    user_id: userId,
    actor_id: actorId,
    kind: 'referral',
    title: good
      ? `${siteName} referred — patient on service`
      : `${W().A_referral} from ${siteName} was declined`,
    body: good
      ? [therapy ? `${therapy}.` : null, 'You were there before it came in.']
        .filter(Boolean).join(' ')
      : [therapy ? `${therapy}.` : null, 'Worth knowing next time you are in.']
        .filter(Boolean).join(' '),
    link: '/sites',
  });
}

/**
 * A practice appeared because somebody referred from it, not because it was in
 * the book.
 *
 * Worth telling a manager about precisely because it arrived from the side:
 * nobody has researched it, called it, scored it or put it in a zone, and a
 * row that appears silently among two hundred and forty is a row nobody ever
 * looks at. It is also the most interesting kind of practice there is — one
 * that referred without being asked.
 */
function newPracticeFromReferral({ managerIds, actorId, siteId, name, city }) {
  return Promise.all((managerIds || []).map((id) => push({
    user_id: id,
    actor_id: actorId,
    kind: 'new_site',
    title: `New ${W().office} from ${W().a_referral}: ${name}`,
    body: [city || null, 'It referred before we had it in the book — nobody has called it yet.']
      .filter(Boolean).join(' · '),
    link: `/sites?q=${encodeURIComponent(name)}`,
  })));
}

/**
 * A rep's day was taken away or rebuilt.
 *
 * Adding stops told them; removing a day did not. A rep who looked at their
 * week on Sunday and drove to an empty Tuesday had no way of knowing it had
 * been dropped on Monday afternoon — the app simply showed a different week
 * than the one they remembered, which reads as the app being wrong.
 */
function dayChanged({ userId, actorId, date, what }) {
  const gone = what === 'removed';
  return push({
    user_id: userId,
    actor_id: actorId,
    kind: 'route',
    title: gone ? `Your ${date} route was removed` : `Your ${date} route was rebuilt`,
    body: gone
      ? 'Nothing is planned for that day now.'
      : 'The stops on it have changed — worth a look before you set off.',
    link: `/route?date=${date}`,
  });
}

/**
 * Tomorrow's bookings want confirming.
 *
 * Sent once, at five, and only when there is something to ring about — a
 * reminder that arrives on days with no bookings is one people stop reading.
 */
function confirmTomorrow({ userIds, date, count }) {
  return Promise.all((userIds || []).map((id) => push({
    user_id: id,
    kind: 'confirm',
    title: `${count} booked visit${count === 1 ? '' : 's'} tomorrow to confirm`,
    body: 'A call this afternoon saves a rep a wasted morning.',
    link: '/calls?view=confirm',
  })));
}

/**
 * A booked visit has moved.
 *
 * Told the afternoon before, which is the only time it is still useful:
 * somebody's route has a hole in it and there is an evening to fill it.
 */
function appointmentMoved({ managerIds, actorId, name, date, time, rep }) {
  return Promise.all((managerIds || []).map((id) => push({
    user_id: id,
    actor_id: actorId,
    kind: 'appointment',
    title: `${name} want to move ${date} ${time}`,
    body: rep
      ? `${rep} has that day — their route needs looking at before the morning.`
      : 'Worth re-booking before the day.',
    link: `/assign?view=routes&date=${date}`,
  })));
}

/**
 * A practice referred from behind a closed door.
 *
 * It had been retired, or had told a caller not to ring, or been written off
 * as dead — and then sent a patient anyway. The app has just put it back in
 * the book, and a manager needs to know, because every judgement that led to
 * it being shut off was apparently wrong.
 */
function practiceWokeUp({ managerIds, actorId, siteId, name, city, was }) {
  return Promise.all((managerIds || []).map((id) => push({
    user_id: id,
    actor_id: actorId,
    kind: 'woke_up',
    title: `${name} referred — and it was ${was}`,
    body: [city || null,
      'It is back in the book and marked worth a visit. Worth knowing why it was shut off.',
    ].filter(Boolean).join(' · '),
    link: `/sites?q=${encodeURIComponent(name)}`,
  })));
}

/**
 * A rep says a practice's address is wrong.
 *
 * It goes to the managers because fixing an address is their job and nobody
 * else's — a rep standing outside a house knows the listing is wrong and
 * cannot know what it should be. The notice carries what the rep said rather
 * than a count, because the sentence is the whole content: "this is a house"
 * and "right building, wrong suite" need completely different work.
 */
function addressFlagged({ managerIds, actorId, siteId, name, city, kind, note, who }) {
  const WHAT = {
    not_here: 'nothing of theirs at this address',
    wrong_suite: 'right building, wrong suite',
    closed: 'closed or moved out',
    someone_else: 'a different business is there',
    other: 'address looks wrong',
  };
  return Promise.all((managerIds || []).map((id) => push({
    user_id: id,
    actor_id: actorId,
    kind: 'address_flag',
    title: `${name} — ${WHAT[kind] || WHAT.other}`,
    body: [who ? `${who} reported it` : null, city || null, note || null]
      .filter(Boolean).join(' · '),
    link: `/sites?open=${siteId}`,
  })));
}

/**
 * A visit was booked for a day whose routes already exist.
 *
 * The schedule builder keeps every appointment it can see when it runs. One
 * booked afterwards lands nowhere: on no route, in nobody's day, and the
 * first anybody hears is the practice ringing to ask where the rep was.
 *
 * It goes to the managers because putting it on a route is their job, and it
 * names the rep when exactly one of them is already working that day in that
 * zone — which is the case where the answer is obvious and a tap should do it.
 */
function appointmentOffRoute({ managerIds, actorId, name, date, time, rep }) {
  return Promise.all((managerIds || []).map((id) => push({
    user_id: id,
    actor_id: actorId,
    kind: 'appointment',
    title: `Booked: ${name} on ${date} ${time}, not on any route`,
    body: rep
      ? `${rep} is working that day — it can go straight onto their route.`
      : 'Nobody is routed there that day yet.',
    link: `/assign?view=routes&date=${date}`,
  })));
}

/**
 * A practice asked to be left alone, and it was on somebody's route.
 *
 * Two audiences with one message: the rep whose day just changed, because
 * they would otherwise drive there, and the managers, because a practice
 * closing its door is a territory fact rather than an admin detail.
 */
function practiceDeclined({ userIds, actorId, name, dates, why }) {
  const when = (dates || []).slice(0, 3).join(', ')
    + ((dates || []).length > 3 ? ` and ${dates.length - 3} more` : '');
  return Promise.all((userIds || []).map((id) => push({
    user_id: id,
    actor_id: actorId,
    kind: 'declined',
    title: `${name} came off ${(dates || []).length === 1 ? 'a route' : 'the routes'}`,
    body: [why, when ? `Was planned for ${when}.` : null,
      `A manager can put it back from the ${W().office} page.`].filter(Boolean).join(' '),
    link: `/sites?q=${encodeURIComponent(name)}`,
  })));
}

/**
 * Somebody said something in a thread you are in.
 *
 * Only to the people already in that thread, and anybody named with an @ —
 * never to everyone with an account. A chat that buzzes six phones because
 * somebody typed "thanks" is a chat people turn off, and then the practice
 * threads go back to being text messages.
 */
function messageSent({ userIds, actorId, author, where, conversationId, preview }) {
  return Promise.all((userIds || []).map((id) => push({
    user_id: id,
    actor_id: actorId,
    kind: 'message',
    title: `${author} · ${where}`,
    body: preview || '',
    link: `/chat?c=${conversationId}`,
  })));
}

/**
 * Somebody brought you into a conversation.
 *
 * Sent once, when it happens, rather than leaving the person to find out the
 * next time somebody happens to say something. No preview: nothing from a
 * message body ever leaves the app, and there may be nothing said yet anyway.
 */
function chatAdded({ userId, actorId, conversationId, title }) {
  return push({
    user_id: userId,
    actor_id: actorId,
    // Its own kind, not 'message'. Being brought into a conversation is a
    // different event from somebody speaking in one, and counting it as a
    // message makes "how many messages have I missed" wrong.
    kind: 'chat_added',
    title: `You were added to ${title}`,
    body: 'Open it to see what it is about.',
    link: `/chat?c=${conversationId}`,
  });
}

/**
 * The Stuck list got longer.
 *
 * Once a day at most, and only when it grew. The list itself is a screen a
 * manager can read in ten seconds, so this says how many and nothing else —
 * a notice that reproduces the screen is a notice that replaces reading it.
 */
function stuckGrew({ managerIds, actorId, total, added }) {
  return Promise.all((managerIds || []).map((id) => push({
    user_id: id,
    actor_id: actorId,
    kind: 'stuck',
    title: `${added} more thing${added === 1 ? '' : 's'} have stopped moving`,
    body: `${total} in all on the Stuck list — ${W().referrals} waiting on something, `
      + `${W().offices} nobody can reach, visits never written up.`,
    link: '/dashboard?view=stuck',
  })));
}

/**
 * A rep was told a referral is coming.
 *
 * Intake is the only team that can act on this and the last team to hear it:
 * the referral turns up on a fax or in a data feed days later with nothing on it
 * connecting it to a visit. Knowing it is coming is what lets them match it
 * to the practice rather than logging it as another inbound from nowhere.
 *
 * It names the rep because intake may need to ask them what was said. It does
 * not count anybody's referrals — see the note in src/attribution.js.
 */
function referralExpected({ userIds, actorId, repName, siteId, siteName }) {
  return Promise.all((userIds || []).map((id) => push({
    user_id: id,
    actor_id: actorId,
    kind: 'referral_expected',
    title: `${repName || 'A rep'} expects ${W().a_referral} from ${siteName}`,
    body: 'They said on the visit that they have a patient for us. '
      + 'Worth watching for it, and chasing if it does not arrive.',
    link: `/review?view=referrals&site=${siteId}`,
  })));
}

/**
 * The phone has given up on a practice.
 *
 * Three calls in a row and nobody picked up, so the queue has stopped offering
 * it and somebody has to decide what happens next — a better number, a rep at
 * the door, or keep dialing. That decision is a manager's, and nothing else
 * in the app would ever surface it: a practice quietly leaving the queue looks
 * exactly like a practice that was finished with.
 *
 * It counts the unanswered calls at one practice, which is a fact about the
 * practice. It does not count anybody's calls — see the note in
 * src/attribution.js.
 */
function needsDiscoveryVisit({ managerIds, actorId, siteId, name, city, tries }) {
  const n = Number(tries) || 3;
  return Promise.all((managerIds || []).map((id) => push({
    user_id: id,
    actor_id: actorId,
    kind: 'needs_visit',
    title: `${name} never answers the phone`,
    body: [city || null,
      `${n} calls in a row with nobody picking up, so it has come out of the calling list.`,
      'It needs a better number or a rep at the door.'].filter(Boolean).join(' · '),
    link: '/assign?view=calling',
  })));
}

// --- reading them -----------------------------------------------------------

async function listFor(userId, limit = 20) {
  const n = Math.max(1, Math.min(100, Number(limit) || 20));
  return db.many(
    `SELECT f.id, f.kind, f.title, f.body, f.link, f.created_at, f.read_at,
            u.name AS actor_name
       FROM notifications f
       LEFT JOIN users u ON u.id = f.actor_id
      WHERE f.user_id = $1
      ORDER BY f.created_at DESC
      LIMIT $2`,
    [userId, n]
  );
}

async function unreadCount(userId) {
  const r = await db.one(
    'SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL',
    [userId]
  );
  return r ? r.n : 0;
}

/**
 * Mark some, or all, as read. Scoped to the user on purpose: an id from
 * somebody else's list must do nothing rather than quietly work.
 */
async function markRead(userId, ids) {
  if (Array.isArray(ids) && ids.length) {
    const r = await db.query(
      `UPDATE notifications SET read_at = now()
        WHERE user_id = $1 AND id = ANY($2::int[]) AND read_at IS NULL`,
      [userId, ids]
    );
    return r.rowCount;
  }
  const r = await db.query(
    'UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL',
    [userId]
  );
  return r.rowCount;
}

// --- retention --------------------------------------------------------------

async function sweep() {
  const days = Math.max(1, Math.min(365, KEEP_DAYS));
  const r = await db.query(
    `DELETE FROM notifications
      WHERE read_at IS NOT NULL AND created_at < now() - ($1 || ' days')::interval`,
    [String(days)]
  );
  if (r.rowCount) console.log(`notifications: removed ${r.rowCount} read notice(s)`);
  return { removed: r.rowCount, keep_days: days };
}

function start() {
  if (timer) return;
  sweep().catch((e) => console.error('notification sweep failed:', e.message));
  timer = setInterval(() => {
    sweep().catch((e) => console.error('notification sweep failed:', e.message));
  }, DAY_MS);
  timer.unref?.();
}

function stop() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = {
  addressFlagged,
  chatAdded,
  push, routeAssigned, stopsAdded, callsAssigned, referralMoved,
  newPracticeFromReferral, needsDiscoveryVisit, referralExpected, stuckGrew, messageSent,
  practiceDeclined, appointmentOffRoute, practiceWokeUp, appointmentMoved,
  confirmTomorrow, dayChanged,
  tomorrowsRoute, visitBooked, followupAssigned, callbackDue, dayLeftUndone,
  nobodyOutTomorrow,
  listFor, unreadCount, markRead, sweep, start, stop,
};
