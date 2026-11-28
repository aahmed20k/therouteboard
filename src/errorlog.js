// Error references.
//
// The problem this solves: a failure here is seen by someone who cannot read a
// stack trace and cannot get at the server. They see "Something went wrong on
// our end", they screenshot it, and that screenshot is the entire bug report.
// Working out what actually happened then means guessing from the description,
// which is slow and often wrong.
//
// So every failure gets a short reference. The user sees it, the full record
// goes to three places, and the reference is enough to find it in any of them:
//
//   1. The console, always and first, so it is in the host's logs even if
//      everything else is broken.
//   2. A ring buffer in memory, which survives a database outage — the case
//      where the other two are useless and the error matters most.
//   3. The error_log table, which survives a restart or a deploy — the case
//      where somebody sends the screenshot tomorrow morning.
//
// Client-side errors land here too. A page whose JavaScript dies used to leave
// no trace anywhere: the screen simply stopped responding and nothing was
// logged, because the browser is where it happened.

const crypto = require('crypto');
const db = require('./db');

// No 0/O or 1/I/L: this gets read off a photograph of a phone screen and
// typed into a chat message. Uppercase for the same reason.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const REF_LEN = 6;

const RING_MAX = 200;
const ring = [];

function newRef() {
  const bytes = crypto.randomBytes(REF_LEN);
  let out = '';
  for (let i = 0; i < REF_LEN; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

// Query string keys, never their values. Knowing a request carried `offset` and
// `limit` is most of what locates a paging bug; the values are the user's data
// and have no business in a log that outlives the request.
function queryKeys(req) {
  try { return Object.keys(req.query || {}).sort(); } catch (e) { return []; }
}

function push(rec) {
  ring.push(rec);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  return rec;
}

// Best-effort, and deliberately not awaited by the caller. Two reasons: the
// response should not wait on a log write, and the error being recorded is
// sometimes the database itself, in which case this fails and the console and
// the ring buffer are all there is. A logger that only works when nothing is
// wrong would be worse than none.
function persist(rec) {
  db.query(
    `INSERT INTO error_log (ref, at, kind, status, method, path, user_id, role, message, detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (ref) DO NOTHING`,
    [rec.ref, rec.at, rec.kind, rec.status, rec.method, rec.path,
     rec.user_id, rec.role, rec.message, JSON.stringify(rec.detail || {})]
  ).catch((e) => {
    // One line, not a stack: if the database is down this would otherwise fire
    // on every single request and bury the original errors.
    console.error(`errorlog: could not persist ${rec.ref} (${e.message})`);
  });
}

/**
 * Record a server-side failure. Returns the reference to show the user.
 */
function record(err, req, status) {
  const user = (req && req.user) || null;
  const rec = push({
    ref: newRef(),
    at: new Date().toISOString(),
    kind: 'server',
    status: status || err.status || 500,
    method: req ? req.method : null,
    path: req ? (req.originalUrl || req.path || '').split('?')[0] : null,
    user_id: user ? user.id : null,
    role: user ? user.role : null,
    message: String((err && err.message) || err || 'Unknown error'),
    detail: {
      stack: err && err.stack ? String(err.stack).split('\n').slice(0, 25).join('\n') : null,
      code: err && err.code ? String(err.code) : null,
      query_keys: queryKeys(req),
    },
  });

  // First and unconditionally. The reference leads the line so that grepping
  // the host's log for what the user screenshotted finds this.
  console.error(`[${rec.ref}] ${rec.status} ${rec.method} ${rec.path} — ${rec.message}`);
  if (rec.detail.stack) console.error(rec.detail.stack);

  persist(rec);
  return rec.ref;
}

/**
 * Record a JavaScript error that happened in somebody's browser.
 */
function recordClient(payload, req) {
  const user = (req && req.user) || null;
  const p = payload || {};
  const str = (v, max = 500) => (v == null ? null : String(v).slice(0, max));
  const rec = push({
    ref: newRef(),
    at: new Date().toISOString(),
    kind: 'client',
    status: null,
    method: null,
    path: str(p.page, 200),
    user_id: user ? user.id : null,
    role: user ? user.role : null,
    message: str(p.message) || 'Unknown client error',
    detail: {
      stack: str(p.stack, 4000),
      source: str(p.source, 300),
      line: Number(p.line) || null,
      col: Number(p.col) || null,
      // Which build of the app the page was running. A client error against a
      // build that is no longer deployed is a stale page, not a bug.
      build: str(p.build, 80),
      agent: str((req && req.get && req.get('user-agent')) || null, 300),
      kind: str(p.kind, 40),
    },
  });

  console.error(`[${rec.ref}] client ${rec.detail.kind || 'error'} on ${rec.path} — ${rec.message}`);
  if (rec.detail.stack) console.error(rec.detail.stack);

  persist(rec);
  return rec.ref;
}

// What is in memory right now. Always available, even with no database.
function recent(limit = 50) {
  const n = Math.max(1, Math.min(RING_MAX, Number(limit) || 50));
  return ring.slice(-n).reverse();
}

// The durable record, which is the one that answers "this happened yesterday".
// Falls back to memory when the database cannot be reached, because that is
// precisely when somebody is looking.
async function history(limit = 50) {
  const n = Math.max(1, Math.min(500, Number(limit) || 50));
  try {
    const rows = await db.many(
      `SELECT e.ref, e.at, e.kind, e.status, e.method, e.path, e.role,
              e.message, e.detail, u.name AS user_name
         FROM error_log e
         LEFT JOIN users u ON u.id = e.user_id
        ORDER BY e.at DESC LIMIT $1`,
      [n]
    );
    return { source: 'database', errors: rows };
  } catch (e) {
    return { source: 'memory', note: `database unreachable (${e.message})`, errors: recent(n) };
  }
}

async function find(ref) {
  const key = String(ref || '').trim().toUpperCase();
  if (!key) return null;
  const inRing = ring.find((r) => r.ref === key);
  try {
    const row = await db.one(
      `SELECT e.*, u.name AS user_name FROM error_log e
         LEFT JOIN users u ON u.id = e.user_id WHERE e.ref = $1`,
      [key]
    );
    if (row) return row;
  } catch (e) { /* fall through to memory */ }
  return inRing || null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
let timer = null;

// Errors are for troubleshooting, not history. Two weeks is long enough that a
// screenshot sent on Monday about something that happened on a Friday still
// resolves, and short enough that the table never needs thinking about.
const KEEP_DAYS = Number(process.env.ERROR_LOG_DAYS || 14);

async function sweep() {
  const days = Math.max(1, Math.min(365, KEEP_DAYS));
  const r = await db.query(
    `DELETE FROM error_log WHERE at < now() - ($1 || ' days')::interval`,
    [String(days)]
  );
  if (r.rowCount) console.log(`error log: removed ${r.rowCount} record(s) older than ${days} days`);
  return { removed: r.rowCount, keep_days: days };
}

function start() {
  if (timer) return;
  sweep().catch((e) => console.error('error log sweep failed:', e.message));
  timer = setInterval(() => {
    sweep().catch((e) => console.error('error log sweep failed:', e.message));
  }, DAY_MS);
  timer.unref?.();
}

function stop() { if (timer) { clearInterval(timer); timer = null; } }

// tests
function _reset() { ring.length = 0; }

module.exports = {
  record, recordClient, recent, history, find, sweep, start, stop,
  newRef, _reset, RING_MAX,
};
