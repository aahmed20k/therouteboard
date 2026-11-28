#!/usr/bin/env node
// Create the first account, or add one from the command line.
//   node scripts/add-user.js you@example.com "Your Name" manager [password]
// With no password an invite link is printed instead.
require('dotenv').config();
const db = require('../src/db');
const auth = require('../src/auth');

(async () => {
  const [email, name, role, password] = process.argv.slice(2);
  if (!email || !name || !role) {
    console.error('usage: node scripts/add-user.js <email> <name> <rep|manager|owner|intake|caller> [password]');
    process.exit(1);
  }
  const existing = await db.one('SELECT id FROM users WHERE lower(email) = lower($1)', [email]);
  if (existing) { console.error(`${email} already exists (id ${existing.id}).`); process.exit(1); }

  const user = await auth.createUser({ email, name, role, password: password || null, invited: !password });
  console.log(`created ${user.email} as ${user.role} (id ${user.id})`);
  if (user.invite_token) {
    const base = process.env.APP_URL || 'http://localhost:3000';
    console.log(`invite link: ${base}/invite?token=${user.invite_token}`);
  }
  await db.pool.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
