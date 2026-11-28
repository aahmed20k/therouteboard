// Diagnostics.
//
// Two things to read and one thing to write:
//
//   GET  /api/_diag/errors        what has failed, newest first
//   GET  /api/_diag/errors/:ref   the stack behind a reference a user quoted
//   GET  /api/_diag/requests      what every endpoint costs, in time and bytes
//   POST /api/_diag/client-error  a page reporting its own JavaScript error
//
// Reading is manager-only. Writing is open to anyone signed in, because the
// whole point of the client error report is that it comes from whatever screen
// just broke, under whatever account was looking at it.
//
// Deliberately not a data-health page. Row counts, therapy weights and the rest
// belong on screens that already show them, and a second place to read the same
// numbers is a second place to keep correct.

const express = require('express');
const auth = require('../auth');
const errorlog = require('../errorlog');
const reqlog = require('../reqlog');
const notify = require('../notify');
const push = require('../push');
const chat = require('../chat');

const router = express.Router();
const { requireAuth, requirePermission } = auth;
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// What exists, so that finding the rest does not need the source code.
router.get('/_diag', requireAuth, requirePermission('users:manage'), (req, res) => {
  res.json({
    errors: errorlog.recent(1).length ? '/api/_diag/errors' : '/api/_diag/errors (none yet)',
    one_error: '/api/_diag/errors/:ref',
    requests: '/api/_diag/requests',
    request_summary: reqlog.summary(),
    push: '/api/push/devices',
  });
});

// ---------------------------------------------------------- notifications ---
//
// Yours and only yours. There is no way to read anyone else's and no
// permission that grants it: a manager who wants to know what a rep was told
// can see the route and the assignment themselves.

// One request a tick, instead of two.
//
// Every page polls the bell and the message badge on the same heartbeat, and
// they were two separate requests — so a manager with the dashboard open all
// morning made four requests a minute to put two small numbers in a header.
// Worse, the bell's request fetched the twenty most recent notices in full
// every time, to show a count: the items are only ever needed when somebody
// opens the bell, and then they are fetched again anyway.
//
// So the heartbeat asks for the two numbers and nothing else, in one request,
// and the list is fetched when the sheet opens.
router.get('/pulse', requireAuth, wrap(async (req, res) => {
  const [notices, messages] = await Promise.all([
    notify.unreadCount(req.user.id),
    // Chat is a feature a deployment can be without. A failure here must cost
    // the message badge, not the bell beside it.
    chat.unreadCount(req.user.id).catch(() => 0),
  ]);
  res.json({ notifications: notices, messages });
}));

router.get('/notifications', requireAuth, wrap(async (req, res) => {
  const [items, unread] = await Promise.all([
    notify.listFor(req.user.id, req.query.limit),
    notify.unreadCount(req.user.id),
  ]);
  res.json({ unread, items });
}));

router.post('/notifications/read', requireAuth, wrap(async (req, res) => {
  const b = req.body || {};
  const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Number.isInteger) : null;
  const marked = await notify.markRead(req.user.id, ids);
  res.json({ marked, unread: await notify.unreadCount(req.user.id) });
}));

// ------------------------------------------------------------------- push ---
//
// Alerts that reach a phone with the app closed. Also yours and only yours:
// there is no endpoint here that registers, lists or cancels somebody else's
// device, and no permission that would grant it. A manager who wants a rep to
// get alerts has to ask the rep to switch them on.

// The public half of the server's key pair, which a browser needs before it
// can subscribe. Open without a session on purpose: it is a public key, the
// service worker fetches it when no page is open and the session may have
// lapsed, and withholding it protects nothing.
router.get('/push/key', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ key: push.publicKey(), configured: push.configured() });
});

// Where a browser says "this is me". Called on every page load once alerts are
// on, which is how a rotated subscription gets noticed, so it has to be cheap
// and idempotent — see the upsert in push.save().
router.post('/push/subscribe', requireAuth, wrap(async (req, res) => {
  const b = req.body || {};
  if (!push.configured()) {
    return res.status(503).json({ error: 'Push alerts are not set up on this server.' });
  }
  // A browser that rotated its own subscription sends the one it replaced, so
  // the dead row goes rather than sitting there failing until a push service
  // gets round to answering 410.
  if (b.old_endpoint) await push.remove(req.user.id, b.old_endpoint);
  const row = await push.save({
    userId: req.user.id,
    subscription: b.subscription,
    label: b.label,
  });
  if (!row) return res.status(400).json({ error: 'That subscription is not usable.' });
  res.json({ ok: true, devices: await push.countFor(req.user.id) });
}));

router.post('/push/unsubscribe', requireAuth, wrap(async (req, res) => {
  const b = req.body || {};
  const removed = await push.remove(req.user.id, b.endpoint);
  res.json({ removed, devices: await push.countFor(req.user.id) });
}));

// What this account has registered, so a person can see that their phone is on
// the list and that it is still being reached.
router.get('/push/devices', requireAuth, wrap(async (req, res) => {
  res.json({ ...push.status(), devices: await push.listFor(req.user.id) });
}));

// Prove it on the device in your hand. The push equivalent of
// /_diag/selftest, and open to anyone signed in for the same reason: the only
// phone worth testing is the one the person asking is holding.
router.post('/push/test', requireAuth, wrap(async (req, res) => {
  res.json(await push.sendTest(req.user.id));
}));

// Prove the chain works, on demand.
//
// This throws on purpose and is meant to: it is the only way to confirm, on a
// deployment you cannot attach a debugger to, that a failure really does
// produce a reference, reach the console, and land in the table — before the
// first real failure, rather than discovering the logging was broken at the
// moment somebody needed it.
//
// Manager-only, and the worst anyone can do with it is write a row saying they
// pressed it.
router.get('/_diag/selftest', requireAuth, requirePermission('users:manage'), () => {
  throw new Error('Deliberate test failure from /api/_diag/selftest — nothing is wrong.');
});

// Across everyone, for whoever runs the app: is push switched on at all, how
// many devices are registered, and are any of them failing. Deliberately
// counts only — no endpoints, no labels, no way to tell whose phone is whose.
// A manager needs to know that alerts are working, not who has them on.
router.get('/_diag/push', requireAuth, requirePermission('users:manage'),
  wrap(async (req, res) => { res.json(await push.overview()); }));

// ------------------------------------------------------------------ errors ---

router.get('/_diag/errors', requireAuth, requirePermission('users:manage'),
  wrap(async (req, res) => {
    const h = await errorlog.history(req.query.limit);
    res.json({
      ...h,
      // What is in this process's memory, which is the only thing that still
      // works when the failure being investigated is the database itself.
      in_memory: errorlog.recent(20).length,
    });
  }));

router.get('/_diag/errors/:ref', requireAuth, requirePermission('users:manage'),
  wrap(async (req, res) => {
    const rec = await errorlog.find(req.params.ref);
    if (!rec) {
      return res.status(404).json({
        error: 'No error with that reference. It may have aged out, or the '
             + 'reference may have been misread — they never contain 0, O, 1, I or L.',
      });
    }
    res.json(rec);
  }));

// ---------------------------------------------------------------- requests ---

router.get('/_diag/requests', requireAuth, requirePermission('users:manage'), (req, res) => {
  res.json({
    summary: reqlog.summary(),
    // Heaviest first, by total bytes moved.
    routes: reqlog.rollup(),
    recent: reqlog.recent(req.query.limit || 60),
  });
});

// ------------------------------------------------------- client-side errors --
//
// A page whose JavaScript throws used to leave no trace at all: the screen just
// stopped responding, and because it happened in the browser there was nothing
// in any log. This is where window.onerror ends up.
//
// Rate-limited per account. A thrown error inside a render loop or a scroll
// handler fires hundreds of times a second, and without a cap one broken page
// would fill the error table and push out everything else.
const WINDOW_MS = 5 * 60 * 1000;
const MAX_PER_WINDOW = 20;
const buckets = new Map();   // user id -> { count, resets }

function allow(userId) {
  const now = Date.now();
  let b = buckets.get(userId);
  if (!b || now > b.resets) { b = { count: 0, resets: now + WINDOW_MS }; buckets.set(userId, b); }
  b.count += 1;
  // Keep the map from growing without bound on a long-lived process.
  if (buckets.size > 500) {
    for (const [k, v] of buckets) if (now > v.resets) buckets.delete(k);
  }
  return b.count <= MAX_PER_WINDOW;
}

router.post('/_diag/client-error', requireAuth, (req, res) => {
  if (!allow(req.user.id)) {
    // Not an error: the page did its job, and saying so keeps it from retrying.
    return res.json({ ok: true, throttled: true });
  }
  const ref = errorlog.recordClient(req.body || {}, req);
  res.json({ ok: true, ref });
});

module.exports = router;
