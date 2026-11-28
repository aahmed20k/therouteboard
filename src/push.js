// Making a phone buzz.
//
// The bell in the header already tells someone what has been handed to them,
// but only once they open the app. This is the half that reaches them when they
// have not: a real notification on the lock screen, delivered by Google's or
// Apple's push service, which works whether or not Route Board is open.
//
// How it fits together, because this has more moving parts than anything else
// in here:
//
//   1. The server holds one key pair (VAPID). It never changes. The public half
//      goes to the browser; the private half signs each send.
//   2. A browser that has been granted permission creates a subscription — a
//      URL at its own vendor plus two encryption keys — and posts it here. One
//      row per browser, in push_subscriptions.
//   3. When notify.js writes a notice, it calls fanout() here. Each message is
//      encrypted with that browser's keys so the push service in the middle
//      carries something it cannot read, and handed to the endpoint URL.
//   4. public/sw.js, a service worker, wakes up in the browser, decrypts it and
//      shows the notification.
//
// Three rules hold this to the same standard as the rest of the app:
//
// It is never load-bearing. Every function here swallows its own failures. A
// route that was assigned is assigned whether or not a phone buzzed, and a
// manager must never see "something went wrong" because Google's push service
// was having a bad minute.
//
// It is off until it is configured. No keys in the environment means no push,
// cleanly: the app boots, the bell works, and the screen says alerts are not
// set up rather than offering a switch that cannot work.
//
// Nothing in a payload is private. Push text lands on a locked screen that
// anybody holding the phone can read, so what goes out is deliberately the
// same practice-level wording as the in-app notice — a count, a town, a date.
// No patient anything, which the schema has no room for in the first place.

const https = require('https');
const db = require('./db');

let webpush = null;
let ready = false;
let reason = 'not configured';

// Tests point this at a stub push service with a self-signed certificate.
// Production leaves it null and gets Node's default agent and real TLS checks.
let agent = null;

const PUB = (process.env.VAPID_PUBLIC_KEY || '').trim();
const PRIV = (process.env.VAPID_PRIVATE_KEY || '').trim();
const SUBJECT = (process.env.VAPID_SUBJECT || '').trim();

// How long a push service should hold a message for a phone that is off or out
// of signal. Everything sent from here is same-day work — a route for this
// morning, calls due today — so twelve hours is the point past which the
// message has stopped being useful and a buzz would only be confusing.
const TTL_SECONDS = Number(process.env.PUSH_TTL_SECONDS || 12 * 60 * 60);

// A fan-out is one database read plus a handful of HTTPS requests, and it runs
// while a manager waits for an "assigned" response. This caps how long it can
// hold that up before it gives up and lets the request finish.
const SEND_TIMEOUT_MS = Number(process.env.PUSH_TIMEOUT_MS || 10000);

function init() {
  if (!PUB || !PRIV) { reason = 'VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are not set'; return; }
  // A contactable address is required by the spec, and some push services
  // reject a send without one. Default to a mailto rather than failing, so a
  // half-filled .env still works.
  const subject = /^(mailto:|https?:)/i.test(SUBJECT) ? SUBJECT : 'mailto:admin@localhost';
  try {
    // eslint-disable-next-line global-require
    webpush = require('web-push');
    webpush.setVapidDetails(subject, PUB, PRIV);
    ready = true;
    reason = 'ok';
  } catch (e) {
    // A malformed key pair is the likely cause: a truncated paste, or the two
    // halves swapped. Say so once at boot rather than on every send.
    webpush = null;
    ready = false;
    reason = `push keys rejected: ${e.message}`;
    console.error(`Web Push is off — ${reason}`);
  }
}
init();

const configured = () => ready;
const publicKey = () => (ready ? PUB : null);
const status = () => ({ configured: ready, reason, ttl_seconds: TTL_SECONDS });

// --- subscriptions ----------------------------------------------------------

/**
 * Remember a browser. Returns the row, or null if the browser sent something
 * unusable.
 *
 * Keyed on the endpoint, not the user: the same browser signed in as somebody
 * else is the same browser, and the subscription has to move rather than
 * double. Re-posting an unchanged subscription — which happens on every page
 * load, by design — must be free, hence DO UPDATE rather than DO NOTHING.
 */
async function save({ userId, subscription, label }) {
  const s = subscription || {};
  const k = s.keys || {};
  if (!userId || !s.endpoint || !k.p256dh || !k.auth) return null;
  if (!/^https:\/\//i.test(String(s.endpoint))) return null;
  try {
    return await db.one(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, label)
            VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (endpoint) DO UPDATE
          SET user_id = EXCLUDED.user_id,
              p256dh  = EXCLUDED.p256dh,
              auth    = EXCLUDED.auth,
              label   = COALESCE(EXCLUDED.label, push_subscriptions.label),
              -- A browser that just re-subscribed is reachable again, whatever
              -- it did last week. Leaving a stale fail_count behind would make
              -- a working phone look dead on the Health tab forever.
              fail_count = 0,
              last_fail = NULL
        RETURNING id, user_id, endpoint, label, created_at`,
      [userId, String(s.endpoint), String(k.p256dh), String(k.auth), label ? String(label).slice(0, 120) : null]
    );
  } catch (e) {
    console.error(`push subscription not saved for user ${userId}: ${e.message}`);
    return null;
  }
}

/** Forget one browser. Scoped to the owner, so an endpoint alone is not enough. */
async function remove(userId, endpoint) {
  if (!userId || !endpoint) return 0;
  try {
    const r = await db.query(
      'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
      [userId, String(endpoint)]
    );
    return r.rowCount;
  } catch (e) {
    console.error(`push subscription not removed: ${e.message}`);
    return 0;
  }
}

async function listFor(userId) {
  try {
    return await db.many(
      `SELECT id, label, created_at, last_ok_at, last_fail_at, last_fail, fail_count,
              -- never the whole endpoint: it is a bearer URL. Anyone holding it
              -- can push to that phone without any key of ours.
              right(endpoint, 8) AS tail
         FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at`,
      [userId]
    );
  } catch (e) {
    console.error(`push subscriptions not listed: ${e.message}`);
    return [];
  }
}

async function countFor(userId) {
  try {
    const r = await db.one(
      'SELECT count(*)::int AS n FROM push_subscriptions WHERE user_id = $1', [userId]
    );
    return r ? r.n : 0;
  } catch (e) { return 0; }
}

/** Across everyone, for the Health tab. */
async function overview() {
  try {
    const r = await db.one(
      `SELECT count(*)::int AS devices,
              count(DISTINCT user_id)::int AS people,
              count(*) FILTER (WHERE fail_count > 0)::int AS failing,
              max(last_ok_at) AS last_ok
         FROM push_subscriptions`
    );
    return { ...status(), ...(r || { devices: 0, people: 0, failing: 0, last_ok: null }) };
  } catch (e) {
    return { ...status(), devices: 0, people: 0, failing: 0, last_ok: null, error: e.message };
  }
}

// --- sending ----------------------------------------------------------------

function payloadFor(n) {
  return JSON.stringify({
    title: n.title || 'Route Board',
    body: n.body || '',
    link: n.link || '/',
    // One tag per kind, so a second route notice replaces the first rather than
    // stacking. Three unread badges for the same morning's route is how a
    // notification tray becomes something people swipe away without reading.
    //
    // Messages are the exception, and they have to be: two people writing in
    // two threads are two things to answer, and collapsing them into one
    // would hide the second entirely. So a message is tagged by its thread —
    // a second message in the same conversation still replaces the first,
    // which is the behaviour anybody expects from a chat.
    tag: tagFor(n),
    at: Date.now(),
  });
}

function tagFor(n) {
  const kind = n.kind || 'note';
  if (kind !== 'message') return `rb-${kind}`;
  const m = /[?&]c=(\d+)/.exec(String(n.link || ''));
  return m ? `rb-message-${m[1]}` : 'rb-message';
}

/**
 * Push one notice to every browser a person has registered.
 *
 * Never throws and never rejects. Returns a small tally for the caller's logs;
 * nobody waits on the outcome.
 */
async function fanout(notice) {
  if (!ready || !notice || !notice.user_id) return { sent: 0, gone: 0, failed: 0, skipped: !ready };

  let subs;
  try {
    // Nothing goes to a phone belonging to somebody who has left. Their
    // subscriptions are deleted when they are deactivated; this is the belt
    // to that braces, because a subscription outlives a password and the
    // phone it lives on may not be the company's.
    subs = await db.many(
      `SELECT ps.id, ps.endpoint, ps.p256dh, ps.auth
         FROM push_subscriptions ps
         JOIN users u ON u.id = ps.user_id AND u.active
        WHERE ps.user_id = $1`,
      [notice.user_id]
    );
  } catch (e) {
    console.error(`push fan-out could not read subscriptions: ${e.message}`);
    return { sent: 0, gone: 0, failed: 0 };
  }
  if (!subs.length) return { sent: 0, gone: 0, failed: 0 };

  const payload = payloadFor(notice);
  const out = { sent: 0, gone: 0, failed: 0 };

  await Promise.all(subs.map(async (row) => {
    try {
      await webpush.sendNotification(
        { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
        payload,
        {
          TTL: TTL_SECONDS,
          // These are work items for the day in front of someone, so they are
          // worth waking a phone from a doze for. The alternative, 'normal',
          // lets a push service sit on the message until the phone next wakes
          // on its own, which on Android can be twenty minutes.
          urgency: 'high',
          timeout: SEND_TIMEOUT_MS,
          ...(agent ? { agent } : {}),
        }
      );
      out.sent += 1;
      await db.query(
        'UPDATE push_subscriptions SET last_ok_at = now(), fail_count = 0, last_fail = NULL WHERE id = $1',
        [row.id]
      ).catch(() => {});
    } catch (e) {
      const code = e && e.statusCode;
      // 404 and 410 are the push service saying this subscription no longer
      // exists — the app was uninstalled, the browser data cleared, the
      // permission revoked. It will never work again, so delete it rather than
      // retrying it forever. Everything else may be temporary (429 rate limit,
      // 500 at the vendor, a dropped connection), so the row stays and the
      // failure is counted where somebody can see it.
      if (code === 404 || code === 410) {
        out.gone += 1;
        await db.query('DELETE FROM push_subscriptions WHERE id = $1', [row.id]).catch(() => {});
      } else {
        out.failed += 1;
        const why = `${code || 'no response'}: ${String(e.message || '').slice(0, 200)}`;
        await db.query(
          `UPDATE push_subscriptions
              SET last_fail_at = now(), last_fail = $2, fail_count = fail_count + 1
            WHERE id = $1`,
          [row.id, why]
        ).catch(() => {});
        console.error(`push to subscription ${row.id} failed — ${why}`);
      }
    }
  }));

  return out;
}

/**
 * Send a person a notification on purpose, to prove the chain works on a phone
 * nobody can attach a debugger to. The same job as /api/_diag/selftest: find
 * out it is broken before it matters, not after.
 */
async function sendTest(userId) {
  if (!ready) return { sent: 0, gone: 0, failed: 0, skipped: true, reason };
  const devices = await countFor(userId);
  if (!devices) return { sent: 0, gone: 0, failed: 0, devices: 0 };
  const r = await fanout({
    user_id: userId,
    kind: 'test',
    title: 'Alerts are working',
    body: 'This is a test from Route Board. Nothing has been assigned to you.',
    link: '/',
  });
  return { ...r, devices };
}

// Tests only. Swaps in an agent that trusts a local stub push service, the
// same shape as errorlog._reset().
function _setAgent(a) { agent = a; }
function _agentFor(opts) { return new https.Agent(opts); }

module.exports = {
  tagFor,
  configured, publicKey, status, overview,
  save, remove, listFor, countFor,
  fanout, sendTest, payloadFor,
  _setAgent, _agentFor,
};
