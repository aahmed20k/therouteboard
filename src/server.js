require('dotenv').config();

const path = require('path');
const express = require('express');
const compression = require('compression');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);

const db = require('./db');
const auth = require('./auth');
const api = require('./routes/api');
const retention = require('./retention');
const errorlog = require('./errorlog');
const notify = require('./notify');
const stuck = require('./stuck');
const tmpsweep = require('./tmpsweep');
const dayBefore = require('./daybefore');
const callbacks = require('./callbacks');
const attribution = require('./attribution');
const reqlog = require('./reqlog');
const diag = require('./routes/diag');
const bootstrap = require('./bootstrap');
const basegeo = require('./basegeo');
const encounter = require('./routes/encounter');
const manager = require('./routes/manager');
const calendarRoutes = require('./routes/calendar');
const scheduleRoutes = require('./routes/schedule');
const calls = require('./routes/calls');
const chatRoutes = require('./routes/chat');
const reset = require('./routes/reset');
const stageRoutes = require('./routes/stageroutes');
const lineRoutes = require('./routes/lineroutes');
const accountRoutes = require('./routes/account');
const account = require('./account');
const assets = require('./assets');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const PROD = process.env.NODE_ENV === 'production';

if (!process.env.SESSION_SECRET) {
  if (PROD) {
    console.error('SESSION_SECRET must be set in production.');
    process.exit(1);
  }
  console.warn('SESSION_SECRET not set — using a throwaway dev secret.');
}

// Render and Fly terminate TLS at the edge, so trust the proxy or secure
// cookies will never be sent.
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Gzip everything. The biggest responses here are JSON lists — the sites list
// alone is a quarter of a megabyte raw — and the rep is usually on a phone on
// mobile data, where transfer, not query time, is what they wait for.
app.use(compression());

// After compression, on purpose. Compression replaces res.write, so wrapping it
// from here counts the bytes the handler produced rather than the bytes that go
// over the wire — and the uncompressed size is the one that matters, because it
// is what the browser parses and keeps in memory. See src/reqlog.js.
app.use(reqlog.middleware);

app.use(assets.header);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));

// Files, before anything that needs a session.
//
// These used to be mounted at the bottom of this file, which put them behind
// the session middleware — so every stylesheet, every script, every icon cost
// a SELECT to load a session and, because of `rolling`, an UPDATE to push its
// expiry out. A phone opening the route screen asks for about a dozen files,
// which was two dozen database round trips to serve bytes that are the same
// for everyone and need no identity at all.
//
// Nothing under /static is private: it is the same JavaScript and CSS every
// signed-out login page already serves. The guarded pages — the HTML that
// knows who you are — are mounted further down, behind their permissions, and
// are unaffected.
//
// Vendored libraries are version-pinned and only change when someone re-runs
// `npm run vendor`, so a phone should never ask for Leaflet twice. App code
// gets an hour, short enough that a deploy reaches people the same morning.
app.use('/static/vendor', express.static(path.join(__dirname, '..', 'public', 'vendor'), {
  maxAge: PROD ? '365d' : 0,
  immutable: PROD,
  index: false,
}));

// Stylesheets and scripts are requested with ?v=<hash of the file>, so a
// changed file is a different URL and a phone can never pair new JavaScript
// with yesterday's CSS. See src/assets.js.
app.use('/static', express.static(path.join(__dirname, '..', 'public'), {
  maxAge: 0,
  index: false,
  setHeaders: assets.setHeaders,
}));

// The stage rules, served to the browser from src/ rather than copied into
// public/.
//
// The debrief has to tell a rep what their answers are about to do to the
// practice before they press Save, so the rule runs in the browser; the
// server has to decide the same thing afterwards. One file loaded by both
// cannot drift. src/stages.js is pure — no require, no clock, no database —
// precisely so that this is possible without a build step.
//
// Nothing else in src/ is served, and nothing else should be.
app.get('/js/stages.js', (req, res) => {
  res.type('application/javascript');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'stages.js'));
});

// express-session pushes a session's expiry out on every response, which with
// `rolling` is an UPDATE per request. On a screen that polls every five
// seconds that is twelve writes a minute, per open tab, to extend an expiry
// that is twelve hours away — and in the measurement that made session traffic
// 85% of all the SQL this app ran.
//
// Turning the touch off entirely (`disableTouch`) is the obvious move and the
// wrong one: the row's expiry would then be fixed at sign-in, so somebody who
// signs in at seven and is still working at seven in the evening gets thrown
// out mid-sentence. The expiry does need to slide. It just does not need to
// slide twelve times a minute.
//
// So it slides at most once every five minutes per session. The cookie still
// slides on every response — that is `rolling`, and it costs nothing — so the
// two stay within five minutes of each other against a twelve-hour window.
const TOUCH_EVERY_MS = 5 * 60 * 1000;
const touched = new Map(); // sid -> when we last pushed its expiry out

// The user row, fetched by the same statement as the session.
//
// Every authenticated request needs two things out of the database before any
// handler runs: the session, and the user it names — the second because a
// disabled account or a changed role has to take effect on the very next
// request, not whenever a cache expires (see auth.attachUser). That was two
// statements, and the second one was a primary-key read repeated twelve times
// a minute per open screen.
//
// They are one statement now. The store's own read is replaced with a query
// that fetches the session and left-joins the user named inside it, and the
// row is handed to attachUser through req. A cache would have been less code
// and the wrong trade: nothing here is stale by even a request.
//
// The join is a LEFT JOIN and everything about it is optional. A session with
// no user in it, a user id that is not a number, a session shape this does not
// understand — all of them yield no row, and attachUser falls back to the
// query it always had. The worst case is the behaviour from before this
// change.
const SESSION_WITH_USER = `
  SELECT s.sess,
         u.id AS u_id, u.email AS u_email, u.name AS u_name,
         u.role AS u_role, u.active AS u_active, u.prefs AS u_prefs
    FROM session s
    LEFT JOIN users u
      ON u.id = CASE
                  WHEN jsonb_typeof(s.sess::jsonb -> 'user' -> 'id') = 'number'
                    THEN (s.sess::jsonb -> 'user' ->> 'id')::int
                  ELSE NULL
                END
   WHERE s.sid = $1 AND s.expire >= to_timestamp($2)`;

// Keyed by sid, read once by the middleware below and dropped. Concurrent
// requests on one sid are the same user reading the same row, so a value one
// of them left behind is the value the other would have fetched; attachUser
// checks the id regardless before trusting it.
const alongside = new Map();

function sessionWithUser(store) {
  const real = store.get.bind(store);
  store.get = async (sid, cb) => {
    try {
      const { rows } = await db.pool.query(SESSION_WITH_USER,
        [sid, Math.floor(Date.now() / 1000)]);
      if (!rows.length) return cb(null, null);
      const r = rows[0];
      if (r.u_id != null) {
        alongside.set(sid, {
          id: r.u_id, email: r.u_email, name: r.u_name,
          role: r.u_role, active: r.u_active, prefs: r.u_prefs,
        });
      } else {
        alongside.delete(sid);
      }
      const sess = typeof r.sess === 'string' ? JSON.parse(r.sess) : r.sess;
      return cb(null, sess);
    } catch (e) {
      // Anything unexpected about the query above and the store does what it
      // always did. A session read is not the place to be clever.
      alongside.delete(sid);
      return real(sid, cb);
    }
  };
  return store;
}

// Hand it to attachUser and take it out of the map in the same breath, so a
// request that does not reach the middleware cannot leave a row behind.
function carryUser(req, res, next) {
  if (req.sessionID && alongside.has(req.sessionID)) {
    req.sessionUser = alongside.get(req.sessionID);
    alongside.delete(req.sessionID);
  }
  next();
}

function throttleTouch(store) {
  const real = store.touch.bind(store);
  store.touch = (sid, sess, cb) => {
    const now = Date.now();
    const last = touched.get(sid) || 0;
    if (now - last < TOUCH_EVERY_MS) return cb ? cb(null) : undefined;
    touched.set(sid, now);
    // Left alone this grows by one small entry per session for the life of the
    // process. A few thousand is nothing, but a restart every deploy is not a
    // memory strategy, so stale entries go when the map gets big.
    if (touched.size > 5000) {
      for (const [k, t] of touched) if (now - t > TOUCH_EVERY_MS * 4) touched.delete(k);
    }
    return real(sid, sess, cb);
  };
  return store;
}

app.use(session({
  store: sessionWithUser(throttleTouch(
    new PgSession({ pool: db.pool, tableName: 'session', createTableIfMissing: false })
  )),
  name: 'rb.sid',
  secret: process.env.SESSION_SECRET || 'dev-only-not-secret',
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: PROD,
    maxAge: 1000 * 60 * 60 * 12,
  },
}));

app.use(carryUser);
app.use(auth.attachUser);

// Minimal hardening without pulling in another dependency. No external script
// or style sources: every asset is served from this origin, which also means
// a blocked CDN can never break the app.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    // No inline scripts anywhere: every page's JS lives in /static/js, which is
    // what closes the XSS door that matters. Inline *style* attributes are
    // allowed because the markup uses them for layout and they cannot execute.
    "script-src 'self'",
    // The service worker that receives push notifications, /sw.js. worker-src
    // is supposed to fall back to script-src when it is absent, and in current
    // browsers it does, but the fallback chain has changed before and a
    // silently unregistered worker means silently no alerts. Stated outright.
    "worker-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    // Map tiles are images from whichever tile provider is configured, and that
    // is a runtime setting, so the host cannot be pinned here. Widening to
    // https: covers images only — script-src stays strict, which is the one
    // that actually matters for XSS.
    "img-src 'self' data: https:",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
  ].join('; '));
  next();
});

app.get('/healthz', async (req, res) => {
  try {
    await db.query('SELECT 1');
    // The commit and the start time ride along, so "is the latest deploy
    // live?" can be answered with curl and without signing in — which is the
    // state you are in when a deploy has just failed.
    res.json({
      ok: true,
      commit: assets.COMMIT || null,
      started: assets.STARTED,
      build: res.get('X-Build') || null,
    });
  } catch (e) {
    // the two TLS mismatches are the classic first-deploy failure, and the
    // driver's own wording doesn't tell you what to change
    let hint = null;
    if (/does not support SSL/i.test(e.message)) hint = 'set PG_SSL=off';
    else if (/no pg_hba\.conf entry|SSL off|SSL required/i.test(e.message)) hint = 'set PG_SSL=on';
    if (hint) console.error(`database connect failed (${e.message}) — ${hint}`);
    res.status(503).json({ ok: false, error: 'database unreachable', ...(hint ? { hint } : {}) });
  }
});

// Diagnostics first. Everything under /api/_diag is its own namespace and
// nothing else claims it, but putting it ahead of the rest means no later
// wildcard route can ever shadow it.
app.use('/api', diag);
// The account's words and settings, ahead of the rest: /api/account.js is
// loaded by every page, signed in or not.
app.use('/api', accountRoutes);

// schedule first: manager.js has a generic /export/:what that would otherwise
// swallow /export/schedule.csv
app.use('/api', scheduleRoutes);
app.use('/api', calls);
app.use('/api', chatRoutes);
app.use('/api', reset);
app.use('/api', calendarRoutes);
app.use('/api', stageRoutes);
app.use('/api', lineRoutes);
app.use('/api', manager);
app.use('/api', encounter);
app.use('/api', api);

// The notes add-on. One line, and the only place anything outside
// src/notes/ names it. Off unless NOTES_ENABLED is set on, in which case
// the mount is a no-op and /api/notes is a 404 like any unknown path.
// See src/notes/REMOVAL.md.
//
// It always logs which it is. An add-on that is off for a reason nobody
// asked for — the migration has not run, a setting says no — looks from the
// screen exactly like code that was never deployed, so the reason belongs in
// the boot log every time, not only when somebody set a variable.
require('./notes').mount(app).then((r) => {
  console.log(r.on ? 'notes: on' : `notes: off — ${r.why}`);
}).catch((e) => console.error('notes failed to mount:', e.message));

// The points add-on. One line, and the only place anything outside
// src/points/ names it. On unless POINTS_ENABLED is set to off, in which
// case this is a no-op and /api/points/* is a 404 like any unknown path.
// See src/points/REMOVAL.md.
require('./points').mount(app).then((r) => {
  console.log(r.on ? 'points: on' : `points: off — ${r.why}`);
}).catch((e) => console.error('points failed to mount:', e.message));

// ---- pages -----------------------------------------------------------------
// Each role lands somewhere useful instead of a generic home page.
// Where each role starts when they have not said otherwise. A manager opens
// the app to see how the week is going, not to administer it, so Dashboard
// leads and Manage is one tab away.
const HOME = {
  rep: '/route', manager: '/dashboard', owner: '/dashboard',
  intake: '/intake', caller: '/calls',
};

app.get('/', (req, res) => {
  if (!req.user) return res.redirect('/login');
  const fallback = HOME[req.user.role] || '/route';
  // A chosen start page only applies if the role can actually open it —
  // otherwise a role change would strand someone on a 403.
  const want = (req.user.prefs || {}).start;
  const page = guarded.find(([url]) => url === want);
  const allowed = want && want !== 'auto' && page && auth.can(req.user.role, page[2]);
  res.redirect(allowed ? want : fallback);
});

app.get('/login', (req, res) => assets.send(res, 'login.html'));
app.get('/invite', (req, res) => assets.send(res, 'invite.html'));

// The service worker, from the root rather than /static, because a worker can
// only act on pages inside its own directory: served from /static/js/ it could
// receive a push and then not be allowed to open /route.
//
// Not fingerprinted, unlike every other script here. The browser compares the
// bytes of this file against the copy it holds on its own schedule and updates
// when they differ, which is the mechanism that works when no page is open —
// and a ?v= on it would mean a URL the browser has never seen, i.e. a second
// worker rather than a new version of this one. It is safe to leave unstamped
// because it contains no app code to fall out of step with. See public/sw.js.
app.get('/sw.js', (req, res) => {
  res.set('Cache-Control', 'no-cache')
    .type('application/javascript')
    .sendFile(path.join(__dirname, '..', 'public', 'sw.js'));
});

const guarded = [
  // Two ways in, two permissions. A rep opens this to drive their own day; a
  // manager opens the same page from the "view" link on the Routes tab to see
  // how a rep's day is laid out. The API behind it has always accepted
  // ?user_id from anyone with plan:read:all — only the page was shut.
  // Two ways in: you drive a route, or you build them. A rep has the first, a
  // manager the second — and the manager needs the page because the "view"
  // link on the Routes tab opens a rep's day here. Deliberately not
  // plan:read:all, which an owner also holds: an owner reads the dashboard,
  // they have no business on the screen a rep works from.
  ['/route', 'route.html', ['plan:read:own', 'plan:write']],
  ['/sites', 'sites.html', 'sites:read'],
  // A manager's work used to be ten tabs behind one "Manage" link, which put
  // the thing they do every morning — handing out work — at the same depth as
  // the therapy weights they set once a quarter. These are four pages named
  // after the job rather than the data, and each one is guarded by the
  // permission that job actually needs.
  //
  // Map and Review read everything, so an owner gets both. Assign and Manage
  // used to be manager-only, which left an owner unable to open two of the
  // six screens they are supposed to be able to read. Both now open on a
  // read permission as well.
  //
  // This is a page gate, not a permission: the roles table is untouched and
  // every write behind these screens still asks for plan:write, sites:write,
  // settings:write or users:manage, so an owner reaching one gets a 403 from
  // the endpoint exactly as before. What changes is that they can look.
  ['/assign', 'assign.html', ['plan:write', 'plan:read:all']],
  ['/map', 'map.html', 'plan:read:all'],
  ['/review', 'review.html', 'visits:read:all'],
  ['/manage', 'manage.html', ['users:manage', 'plan:read:all']],
  ['/dashboard', 'dashboard.html', 'dashboard'],
  // Everything already scheduled, on one grid. Same permission as the map:
  // it shows every person's week, so it is for the two roles that are
  // supposed to see every person's week.
  ['/calendar', 'calendar.html', 'plan:read:all'],
  ['/intake', 'intake.html', 'referrals:write'],
  // read access opens the page; the queue and the form need calls:write, which
  // neither an owner nor a manager has — they get the progress and the log
  ['/calls', 'calls.html', 'calls:read:all'],
  // Every role, because the point of a thread attached to a practice is that
  // the caller and the rep are both in it.
  ['/chat', 'chat.html', 'chat'],
  // The first email to a practice. Anybody who can see the practice list can
  // write one; only a manager can change the wording they are all built from.
  ['/email', 'email.html', 'sites:read'],
  // Somewhere to go when the screen does something you did not expect.
  // A manager and an owner get no Help tab in their nav — the Health tab under
  // Manage is this and a great deal more — but the page is deliberately open
  // to them so they can see what their staff see before talking them through
  // it on the phone.
  ['/help', 'help.html', ['help', 'users:manage', 'dashboard']],
];
for (const [url, file, perm] of guarded) {
  app.get(url, auth.requirePermission(perm), (req, res) => assets.send(res, file));
}

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'No such endpoint.' });
  assets.send(res, '404.html', 404);
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || 500;

  // A 4xx is the user being told what to fix — a missing field, the wrong role,
  // a bad spreadsheet. It carries its own explanation and there is nothing to
  // investigate, so it gets no reference and no log line. A 5xx is the app
  // failing, which is the only case where somebody will later need to know what
  // happened; that one gets a reference and a stack trace behind it.
  let ref = null;
  if (status >= 500) {
    ref = errorlog.record(err, req, status);
    // So the request log line for this request points at its own stack.
    res.locals.errorRef = ref;
  }

  // never leak a stack trace or a driver message to the browser
  const message = status >= 500 ? 'Something went wrong on our end.' : err.message;
  if (req.path.startsWith('/api/')) {
    return res.status(status).json({ error: message, ...(ref ? { ref } : {}) });
  }
  res.status(status).type('text/plain').send(ref ? `${message} (ref ${ref})` : message);
});

if (require.main === module) {
  // The account's words, zone, lines and competitors, before the first
  // request. A database that is not there yet leaves the defaults standing.
  account.load().catch((e) => console.error('account settings not loaded:', e.message));
  app.listen(PORT, () => {
    console.log(`Route Board listening on http://localhost:${PORT}`);
    // create the first account if the database has none and the env says to
    bootstrap.run();
    // put the pharmacy on its own street rather than in the middle of its ZIP
    // A death leaves a record where the people who use the app can see it.
    //
    // Node prints an unhandled rejection and exits, and Render restarts us,
    // which is the right behaviour — carrying on after one means running in a
    // state nobody designed. But the only trace was in the host's log, so the
    // Health screen showed a tidy error history and a service that had
    // restarted twice overnight looked exactly like one that had not.
    //
    // Best effort by definition: the process is on its way out and the write
    // may not finish. The console line always lands, and that is the part the
    // host keeps.
    for (const kind of ['uncaughtException', 'unhandledRejection']) {
      process.on(kind, (cause) => {
        const err = cause instanceof Error ? cause : new Error(String(cause));
        err.message = `${kind}: ${err.message}`;
        try { errorlog.record(err, null, 500); } catch (e) { console.error(e.message); }
        // Long enough for the insert to go out, short enough that nobody is
        // left looking at a half-dead process. Not unref'd: this exit is the
        // point.
        setTimeout(() => process.exit(1), 300);
      });
    }

    // code, since every route is measured from it — see src/basegeo.js
    basegeo.start();
    // delete trail breadcrumbs past the retention window, now and daily
    retention.start();
    // and error records past theirs
    errorlog.start();
    // and read notices past theirs
    notify.start();
    // and tell a manager, once a day, when the Stuck list has grown
    stuck.start(notify);
    // and clear away spreadsheets that were previewed and never imported —
    // 25 MB each, and nothing else would ever remove them
    tmpsweep.start();
    // and the callers, at five, what wants confirming for tomorrow; the reps,
    // at the same hour, what tomorrow looks like; and the managers, next
    // morning, any day that ended with stops nobody answered for
    dayBefore.start(notify);
    // and a caller, within the quarter hour, when a call back they promised
    // falls due
    callbacks.start(notify);
    // Work out what preceded any referral that has never been looked at —
    // ones logged before this existed, and any whose lookup failed. Cheap
    // after the first pass; see src/attribution.js.
    attribution.backfill().catch((e) => console.error('referral backfill:', e.message));
  });
}

module.exports = app;
