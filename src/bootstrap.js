// First account, without a shell.
//
// Render's Shell tab is a paid feature, so on the free tier there is no way to
// run scripts/add-user.js against the live service. This creates the first
// account at boot from environment variables instead.
//
// It only ever fires when the users table is completely empty. Once one account
// exists this does nothing, so leaving the variables set is harmless — but
// clearing them after the first sign-in is tidier, and keeps the password out
// of the dashboard.

const db = require('./db');
const auth = require('./auth');

const ROLES = ['manager', 'owner', 'rep', 'intake'];

const isTruthy = (v) => ['1', 'true', 'yes', 'on'].includes(String(v || '').trim().toLowerCase());

// Repair one named account: set its role, optionally reset its password, and
// make sure it is active. Only ever touches the account whose email matches
// BOOTSTRAP_EMAIL, and only when BOOTSTRAP_FORCE is set.
async function repairAccount(email) {
  if (!email) {
    console.error('bootstrap: BOOTSTRAP_FORCE needs BOOTSTRAP_EMAIL naming the account to fix.');
    return { created: false, repaired: false, reason: 'no email' };
  }
  const user = await db.one('SELECT * FROM users WHERE lower(email) = lower($1)', [email]);
  if (!user) {
    console.error(`bootstrap: BOOTSTRAP_FORCE is set but no account matches ${email}.`);
    return { created: false, repaired: false, reason: 'no such account' };
  }

  const wantRole = (process.env.BOOTSTRAP_ROLE || '').trim().toLowerCase();
  if (wantRole && !ROLES.includes(wantRole)) {
    console.error(`bootstrap: BOOTSTRAP_ROLE "${wantRole}" is not one of ${ROLES.join(', ')}.`);
    return { created: false, repaired: false, reason: 'bad role' };
  }

  const password = process.env.BOOTSTRAP_PASSWORD || '';
  const resetPassword = password.length > 0;
  if (resetPassword && password.length < 10) {
    console.error('bootstrap: BOOTSTRAP_PASSWORD must be at least 10 characters. Nothing changed.');
    return { created: false, repaired: false, reason: 'password too short' };
  }

  const changes = [];
  const role = wantRole || user.role;
  if (role !== user.role) changes.push(`role ${user.role} -> ${role}`);
  if (resetPassword) changes.push('password reset');
  if (!user.active) changes.push('re-enabled');

  if (!changes.length) {
    console.log(`bootstrap: ${user.email} already looks right; nothing to change.`);
    return { created: false, repaired: false, reason: 'nothing to change' };
  }

  const hash = resetPassword ? await auth.hashPassword(password) : user.password_hash;
  await db.query(
    `UPDATE users
        SET role = $2,
            password_hash = $3,
            active = TRUE,
            -- a reset password is usable immediately; don't send them through
            -- the invite flow with a token they never received
            must_set_password = CASE WHEN $4 THEN FALSE ELSE must_set_password END,
            invite_token = CASE WHEN $4 THEN NULL ELSE invite_token END
      WHERE id = $1`,
    [user.id, role, hash, resetPassword]
  );
  console.log(`bootstrap: repaired ${user.email} — ${changes.join(', ')}.`);
  console.log('bootstrap: now remove BOOTSTRAP_FORCE and BOOTSTRAP_PASSWORD from your environment.');
  return { created: false, repaired: true, user: { id: user.id, email: user.email, role } };
}

async function ensureFirstUser() {
  const email = (process.env.BOOTSTRAP_EMAIL || '').trim();
  const password = process.env.BOOTSTRAP_PASSWORD || '';
  if (!email && !password) return { created: false, reason: 'not configured' };

  const existing = await db.one('SELECT count(*)::int n FROM users');
  if (existing.n > 0) {
    // Locked out: the one account you made has the wrong role (an owner can't
    // invite anyone, so there is no way back in through the app), or you have
    // forgotten its password. Setting BOOTSTRAP_FORCE repairs that one account
    // on the next start. It is deliberately explicit and never implied — and it
    // grants nothing new, since anyone who can set these variables can already
    // read the database credentials sitting beside them.
    if (isTruthy(process.env.BOOTSTRAP_FORCE)) return repairAccount(email);
    return { created: false, reason: 'accounts already exist' };
  }

  if (!email || !password) {
    console.error(
      'bootstrap: set BOTH BOOTSTRAP_EMAIL and BOOTSTRAP_PASSWORD to create the first account.'
    );
    return { created: false, reason: 'incomplete' };
  }
  if (password.length < 10) {
    console.error('bootstrap: BOOTSTRAP_PASSWORD must be at least 10 characters. No account created.');
    return { created: false, reason: 'password too short' };
  }

  const role = (process.env.BOOTSTRAP_ROLE || 'manager').trim().toLowerCase();
  if (!ROLES.includes(role)) {
    console.error(`bootstrap: BOOTSTRAP_ROLE "${role}" is not one of ${ROLES.join(', ')}.`);
    return { created: false, reason: 'bad role' };
  }

  const name = (process.env.BOOTSTRAP_NAME || '').trim() || email.split('@')[0];
  const user = await auth.createUser({ email, name, role, password });
  console.log(`bootstrap: created the first account — ${user.email} (${user.role}).`);
  console.log('bootstrap: sign in, then clear BOOTSTRAP_PASSWORD from your environment.');
  return { created: true, user: { id: user.id, email: user.email, role: user.role } };
}

// Never let this stop the server from starting.
function run() {
  return ensureFirstUser().catch((e) => {
    console.error('bootstrap failed:', e.message);
    return { created: false, reason: e.message };
  });
}

module.exports = { ensureFirstUser, run };
