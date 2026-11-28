// Authentication and role gates.
//
// Local email + password with invite-only signup. Structured so Microsoft Entra
// or Google sign-in drops in later: add the OIDC callback, look the user up by
// (auth_provider, external_id), and the rest of the app does not change. The
// users table already carries those columns.

const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const db = require('./db');

const ROUNDS = 12;
const ROLES = ['rep', 'manager', 'owner', 'intake', 'caller'];

// What each role may do. Kept as data rather than scattered if-statements so
// the whole permission model is readable in one place.
//
// intel:write is deliberately narrower than sites:write. The caller may correct
// what a practice is called, who to ask for and when to come — the things a
// phone call establishes — but may not retier a site, move its coordinates or
// deactivate it.
//
// calls:write belongs to the caller alone. A manager who can also work the
// queue ends up half-working it: a dozen practices get called by two people on
// the same morning, the cooldown counts calls neither of them made, and the
// day's numbers stop meaning anything. The manager watches the progress and
// plans the routes the calls produce. Nothing stops one person holding both
// jobs — they hold two accounts, and the log says which hat they had on.
//
// chat is held by everybody, deliberately. The whole value of a thread
// attached to a practice is that the caller who could not get past the desk
// and the rep standing outside it are in the same one — a membership model
// here would be five settings screens protecting a conversation these five
// people are already having out loud.
const CAN = {
  // qual:write is the four progression questions and nothing else. A rep
  // standing at the desk is who learns whether they infuse in-house and how
  // far out their chairs are booked, so they have to be able to write them —
  // but 'intel:write' would also hand them visit_policy, provider_days and
  // do_not_call, which belong to the phones. A narrow permission is the
  // smaller change.
  //
  // lines:write is the same shape of decision: where a prescriber sends each
  // of their lines. The file carries one destination per line and is a quarter
  // or more behind, so the person who hears "we moved our IG to Rival Bravo in
  // January" has to be able to record it. Narrow for the same reason as above:
  // 'sites:write' would also hand a rep tiers, zones and deactivation.
  rep:     ['sites:read', 'plan:read:own', 'visits:write', 'visits:read:own', 'contacts:write',
            'qual:write', 'lines:write', 'chat', 'help'],
  manager: ['sites:read', 'sites:write', 'plan:read:all', 'plan:write', 'visits:write',
            'visits:read:all', 'contacts:write', 'referrals:read', 'referrals:write',
            'import', 'users:manage', 'settings:write', 'dashboard',
            'calls:read:all', 'calls:assign', 'data:reset', 'qual:write',
            'lines:write', 'chat'],
  owner:   ['sites:read', 'plan:read:all', 'visits:read:all', 'referrals:read', 'dashboard',
            'calls:read:all', 'chat'],
  intake:  ['sites:read', 'referrals:read', 'referrals:write', 'chat', 'help'],
  caller:  ['sites:read', 'contacts:write', 'calls:write', 'calls:read:all', 'intel:write',
            'qual:write', 'lines:write', 'chat', 'help'],
};

// A permission, or any one of several. Some pages are reachable by more than
// one route through the app: a rep opens /route to drive their own day, and a
// manager opens the same page to look at a rep's. Those are two different
// permissions and the page needs either.
function can(role, permission) {
  const held = CAN[role] || [];
  return Array.isArray(permission)
    ? permission.some((p) => held.includes(p))
    : held.includes(permission);
}

async function hashPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10) {
    throw Object.assign(new Error('Password must be at least 10 characters.'), { status: 400 });
  }
  return bcrypt.hash(pw, ROUNDS);
}

async function verifyPassword(pw, hash) {
  if (!hash) return false;
  return bcrypt.compare(pw, hash);
}

function newInviteToken() {
  return crypto.randomBytes(24).toString('base64url');
}

async function findByEmail(email) {
  return db.one(
    'SELECT * FROM users WHERE lower(email) = lower($1) AND active',
    [String(email || '').trim()]
  );
}

async function createUser({ email, name, role, password = null, invited = true }) {
  if (!ROLES.includes(role)) {
    throw Object.assign(new Error(`Role must be one of: ${ROLES.join(', ')}`), { status: 400 });
  }
  const clean = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) {
    throw Object.assign(new Error('That does not look like an email address.'), { status: 400 });
  }
  const taken = await db.one('SELECT id FROM users WHERE lower(email) = lower($1)', [clean]);
  if (taken) {
    throw Object.assign(
      new Error('Someone with that email already has an account.'), { status: 400 }
    );
  }
  const hash = password ? await hashPassword(password) : null;
  const token = invited && !password ? newInviteToken() : null;
  return db.one(
    `INSERT INTO users (email, name, role, password_hash, invite_token, invite_expires, must_set_password)
     VALUES ($1,$2,$3,$4,$5, CASE WHEN $5::text IS NULL THEN NULL ELSE now() + interval '14 days' END, $6)
     RETURNING id, email, name, role, invite_token, created_at`,
    [clean, String(name || '').trim() || clean, role, hash, token, !password]
  );
}

async function acceptInvite(token, password) {
  const user = await db.one(
    `SELECT * FROM users
     WHERE invite_token = $1 AND active
       AND (invite_expires IS NULL OR invite_expires > now())`,
    [token]
  );
  if (!user) {
    throw Object.assign(new Error('That invite link is not valid or has expired.'), { status: 400 });
  }
  const hash = await hashPassword(password);
  return db.one(
    `UPDATE users SET password_hash = $2, invite_token = NULL, invite_expires = NULL,
            must_set_password = FALSE
     WHERE id = $1 RETURNING id, email, name, role`,
    [user.id, hash]
  );
}

// --- middleware -------------------------------------------------------------

// Re-check the user on every request rather than trusting the session blob.
// Without this, disabling someone leaves their session working until it
// expires, and a role change does not take effect until they sign out. That
// has to keep being true on the very next request: "this account is disabled"
// is not something to be eventually consistent about.
//
// It used to cost a statement of its own, which was fine when it was written
// and stopped being fine when the background refresh went from 30 seconds to
// 5. Twelve polls a minute per open screen, times every screen open in the
// office, each asking the same question about the same handful of rows — and
// in the measurement, session and user traffic together were 85% of all the
// SQL this app ran.
//
// A 30-second cache was the obvious fix and the wrong one, for the reason
// above. So instead the row rides along with the session read, which was
// already happening on every request: one statement fetches the session and
// joins the user to it (see sessionWithUser in src/server.js), and this
// middleware uses what came back. No cache, nothing stale, and one statement
// where there were three.
//
// `req.sessionUser` is what that join found. It is verified against the
// session's own user id before it is trusted, and anything unexpected — a
// session shape the join did not understand, a store that did not go through
// the wrapper — falls through to the query that was always here.
function remember(req, row) {
  req.user = {
    id: row.id, email: row.email, name: row.name, role: row.role,
    prefs: row.prefs || {},
  };
  req.session.user = req.user; // keep the session's role in step with the table
}

async function attachUser(req, res, next) {
  req.user = null;
  const sess = req.session && req.session.user;
  if (!sess || !sess.id) return next();
  const id = Number(sess.id);

  const along = req.sessionUser;
  if (along && Number(along.id) === id) {
    if (!along.active) return req.session.destroy(() => next());
    remember(req, along);
    return next();
  }

  try {
    const row = await db.one(
      'SELECT id, email, name, role, active, prefs FROM users WHERE id = $1', [id]
    );
    if (!row || !row.active) return req.session.destroy(() => next());
    remember(req, row);
    return next();
  } catch (e) {
    return next(e);
  }
}

// Inside a router mounted at /api, req.path is "/sites" — the /api prefix lives
// in baseUrl. Using req.path alone meant API calls got an HTML redirect instead
// of a 401, which a fetch() cannot act on.
function wantsJson(req) {
  return (req.originalUrl || '').startsWith('/api/') ||
    (req.baseUrl || '').startsWith('/api') ||
    (req.get('accept') || '').includes('application/json');
}

function requireAuth(req, res, next) {
  if (req.user) return next();
  if (wantsJson(req)) return res.status(401).json({ error: 'Sign in to continue.' });
  return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
}

function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.user) {
      if (wantsJson(req)) return res.status(401).json({ error: 'Sign in to continue.' });
      return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
    }
    if (!can(req.user.role, permission)) {
      return res.status(403).json({
        error: `Your role (${req.user.role}) cannot do that.`,
        needed: Array.isArray(permission) ? permission.join(' or ') : permission,
      });
    }
    return next();
  };
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in to continue.' });
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: `Only ${roles.join(' or ')} can do that.` });
    }
    return next();
  };
}

const publicUser = (u) => u && ({ id: u.id, email: u.email, name: u.name, role: u.role });

// ---------------------------------------------------- too many attempts ----
//
// Sign-in took unlimited guesses. Six accounts, one of them the owner's, and
// a password field anybody on the internet could hammer.
//
// Counted two ways on purpose. Per email, because that is the account being
// attacked. Per address as well, but much higher, because the front desk and
// the back office share one office IP: one person mistyping their password
// four times must not lock out everyone else, and a limit low enough to stop
// a real attack from one address would do exactly that.
//
// In memory. It resets when Render restarts the process, which is a real
// weakness and still enormously better than no limit — an attacker does not
// get to choose when we deploy. A shared counter would mean a table write on
// every failed sign-in, which is its own denial-of-service.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_EMAIL = 10;
const MAX_PER_ADDRESS = 50;

const failures = new Map();   // key -> { n, first }

function bump(key, now) {
  const f = failures.get(key);
  if (!f || now - f.first > WINDOW_MS) {
    failures.set(key, { n: 1, first: now });
    return 1;
  }
  f.n += 1;
  return f.n;
}

function countFor(key, now) {
  const f = failures.get(key);
  if (!f || now - f.first > WINDOW_MS) return 0;
  return f.n;
}

/**
 * How long this attempt must wait, in seconds, or 0 to go ahead.
 *
 * Asked BEFORE the bcrypt compare, so an attempt that is over the limit
 * costs nothing: twelve rounds of bcrypt is about a quarter of a second of
 * CPU, and a flood of guesses would otherwise be a way to exhaust the
 * instance whether or not any of them were right.
 */
function blockedFor(email, ip, now = Date.now()) {
  const e = countFor(`e:${String(email || '').toLowerCase()}`, now);
  const a = countFor(`a:${ip || '?'}`, now);
  if (e < MAX_PER_EMAIL && a < MAX_PER_ADDRESS) return 0;
  const key = e >= MAX_PER_EMAIL
    ? `e:${String(email || '').toLowerCase()}` : `a:${ip || '?'}`;
  const f = failures.get(key);
  return Math.max(1, Math.ceil((WINDOW_MS - (now - f.first)) / 1000));
}

function recordFailure(email, ip, now = Date.now()) {
  bump(`e:${String(email || '').toLowerCase()}`, now);
  bump(`a:${ip || '?'}`, now);
}

// Only the email key. The address keeps its count: one correct sign-in from
// an office does not vouch for the two hundred wrong ones around it.
function clearFailures(email) {
  failures.delete(`e:${String(email || '').toLowerCase()}`);
}

// For the tests, and for a restart in all but name.
function resetFailures() { failures.clear(); }

// ------------------------------------------------------------- sessions ----

/**
 * Sign somebody in, on a session id they have never held before.
 *
 * The user used to be assigned onto whatever session the browser already
 * had. Anybody who could get a known session id into somebody's browser
 * first — a link, a shared machine, an XSS anywhere on the origin — would
 * still be holding that id after they signed in, and holding it as them.
 * Regenerating is the whole fix and it is one call.
 *
 * express-session's regenerate and save are callback-based, hence the
 * wrapping; everything else here is promises.
 */
function signIn(req, user) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.user = publicUser(user);
      return req.session.save((e2) => (e2 ? reject(e2) : resolve(req.session.user)));
    });
  });
}

/**
 * End every other session this person has.
 *
 * Changing your password because you think somebody else has it did not
 * remove them: their cookie went on working until it expired. Same after a
 * reset link is used. The session store is a table, so this is one delete —
 * `sess` is JSON, and the user id is inside it.
 *
 * Keeps the session doing the asking, so the person changing their password
 * is not signed out of the screen they are standing in front of.
 */
async function endOtherSessions(userId, keepSid) {
  const r = await db.query(
    `DELETE FROM session
      WHERE (sess->'user'->>'id')::int = $1
        AND sid <> COALESCE($2, '')`,
    [userId, keepSid || null],
  );
  return r.rowCount || 0;
}

module.exports = {
  ROLES, CAN, can, hashPassword, verifyPassword, findByEmail, createUser,
  acceptInvite, attachUser, requireAuth, requirePermission, requireRole,
  publicUser, newInviteToken,
  blockedFor, recordFailure, clearFailures, resetFailures,
  signIn, endOtherSessions,
  WINDOW_MS, MAX_PER_EMAIL, MAX_PER_ADDRESS,
};
