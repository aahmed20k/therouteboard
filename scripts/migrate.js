#!/usr/bin/env node
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../src/db');

(async () => {
  const dir = path.join(__dirname, '..', 'migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const done = new Set((await db.many('SELECT filename FROM schema_migrations')).map((r) => r.filename));

  for (const f of files) {
    if (done.has(f)) { console.log(`skip  ${f}`); continue; }
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    await db.tx(async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [f]);
    });
    console.log(`apply ${f}`);
  }
  console.log('migrations up to date');
  await db.pool.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
