const { Pool, types } = require('pg');

// A DATE is a date, not a moment.
//
// pg turns a DATE column into a JS Date at local midnight, and from there
// every path out of it is wrong in a way that only shows up some of the
// time. JSON.stringify gives a UTC timestamp, so a plan_date of 2026-11-20
// reaches the browser as "2026-11-20T05:00:00.000Z" and renders as the 19th
// anywhere west of Greenwich. String(d).slice(0,10) gives "Mon Nov 20".
// Both have been real bugs here, and both were fixed one call site at a
// time with a cast or a helper — which works until somebody adds the next
// query and does not know to.
//
// A DATE column has no time and no zone. Handing it over as the string
// Postgres already stored is the only reading that cannot drift, and it
// makes the wrong version impossible rather than merely discouraged.
// asLocalDay() on the client stays as it is.
types.setTypeParser(types.builtins.DATE, (v) => v);

// Render and Fly both hand you a DATABASE_URL. Managed Postgres there requires
// TLS but presents a cert this client won't have a CA for, hence the relaxed
// rejectUnauthorized in production. Local dev runs plain.
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

// Whether to use TLS. Hosted Postgres reached over the public internet (Neon,
// Supabase, Render's external URL) requires it. A database on the same private
// network as the app does not offer it at all — Render's internal hostnames look
// like `dpg-abc123-a`, with no dots — and asking for TLS there fails the connect
// outright. Getting this wrong is a deploy-day mystery, so: honour an explicit
// setting first, then the connection string, then guess by hostname.
function wantsSsl(url) {
  const forced = (process.env.PG_SSL || '').trim().toLowerCase();
  if (['off', 'false', '0', 'disable'].includes(forced)) return false;
  if (['on', 'true', '1', 'require'].includes(forced)) return true;
  if (/\bsslmode=(disable|allow)\b/.test(url)) return false;
  if (/\bsslmode=(require|verify-ca|verify-full|prefer)\b/.test(url)) return true;
  if (process.env.NODE_ENV !== 'production') return false;

  let host = '';
  try { host = new URL(url).hostname; } catch (e) { host = ''; }
  if (!host || /^(localhost|127\.0\.0\.1|\[?::1\]?)$/.test(host)) return false;
  // a private network name: no dots at all, or an explicitly internal suffix
  if (!host.includes('.') || /\.(internal|local)$/.test(host)) return false;
  return true;
}

const useSsl = wantsSsl(connectionString);

const pool = new Pool({
  connectionString,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  // Free serverless Postgres (Neon, Supabase) suspends after a few minutes idle
  // and keeps only a small connection budget, so stay well under it and give
  // the first query after a cold start time to wake the database. Without a
  // connection timeout a request hangs forever instead of failing cleanly.
  max: Number(process.env.PG_POOL_MAX || 5),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 15000),
});

pool.on('error', (err) => console.error('Unexpected idle client error', err));

async function query(text, params) {
  return pool.query(text, params);
}

async function one(text, params) {
  const r = await pool.query(text, params);
  return r.rows[0] || null;
}

async function many(text, params) {
  const r = await pool.query(text, params);
  return r.rows;
}

// Every write that matters runs in here: logging a call, finishing an
// encounter, committing an import or a month of schedule.
//
// Two things have to be right, and both were learned the hard way.
//
// First: a pooled client loses the pool's own 'error' listener while it is
// checked out, so a socket error during a transaction — the database restarting
// under us, a Render maintenance window — arrives as an unhandled 'error' event
// and takes the whole process down with it. The plain query path above does not
// have this problem; only this one does. One listener fixes it, and it has to be
// removed again or every transaction leaks one.
//
// Second: when the connection is already dead, the ROLLBACK throws too. Letting
// that escape replaces the real error with a confusing one, so it is swallowed
// and the original is rethrown. A client that could not be rolled back is
// destroyed rather than handed back to the pool, because returning a connection
// stuck mid-transaction poisons unrelated requests later.
async function tx(fn) {
  const client = await pool.connect();
  const onErr = (e) => console.error('Transaction client error:', e.message);
  client.on('error', onErr);
  let poisoned = false;
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      poisoned = true;
      console.error('Rollback failed:', rollbackError.message);
    }
    throw e;
  } finally {
    client.off('error', onErr);
    client.release(poisoned || undefined);
  }
}

async function getSetting(key, fallback = null) {
  const row = await one('SELECT value FROM settings WHERE key = $1', [key]);
  return row ? row.value : fallback;
}

// Product line weights as scoring should see them: the saved overrides, with
// switched-off lines at zero. See src/lines.js.
async function getWeights() {
  return require('./lines').effectiveWeights(await getSetting('therapy_weights', {}));
}

module.exports = { pool, query, one, many, tx, getSetting, getWeights };
