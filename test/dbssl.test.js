// does the TLS decision match what each host actually offers?
const path = require('path');
const DB = path.join(__dirname, '..', 'src', 'db.js');

const assert = (label, got, want) => {
  const ok = got === want;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label.padEnd(56)} ${got}${ok ? '' : ` want ${want}`}`);
  return ok;
};
let pass = 0, fail = 0;
const T = (label, url, env, want) => {
  for (const k of ['PG_SSL', 'NODE_ENV']) delete process.env[k];
  Object.assign(process.env, env);
  process.env.DATABASE_URL = url;
  for (const k of Object.keys(require.cache)) if (k === DB) delete require.cache[k];
  const db = require(DB);
  const got = db.pool.options.ssl ? 'ssl' : 'plain';
  assert(label, got, want) ? pass++ : fail++;
  db.pool.end().catch(() => {});
};

const PROD = { NODE_ENV: 'production' };
T('Neon external url (sslmode=require)', 'postgres://u:p@ep-cool-1.us-east-2.aws.neon.tech/db?sslmode=require', PROD, 'ssl');
T('Render private host, no dots', 'postgres://u:p@dpg-abc123-a/routeboard', PROD, 'plain');
T('Render private host, .internal', 'postgres://u:p@dpg-abc123-a.internal/routeboard', PROD, 'plain');
T('Render external host (has dots)', 'postgres://u:p@dpg-abc123-a.ohio-postgres.render.com/db', PROD, 'ssl');
T('PG_SSL=off beats the guess', 'postgres://u:p@db.example.com/db?sslmode=require', { ...PROD, PG_SSL: 'off' }, 'plain');
T('PG_SSL=on beats a private host', 'postgres://u:p@dpg-abc123-a/db', { ...PROD, PG_SSL: 'on' }, 'ssl');
T('sslmode=disable is honoured', 'postgres://u:p@db.example.com/db?sslmode=disable', PROD, 'plain');
T('local dev stays plain', 'postgres://postgres@127.0.0.1:5433/routeboard', {}, 'plain');
T('localhost in production stays plain', 'postgres://postgres@localhost:5432/routeboard', PROD, 'plain');
T('sslmode=require wins outside production', 'postgres://u:p@host.example.com/db?sslmode=require', {}, 'ssl');
T('a malformed url does not crash', 'postgres://not a url', PROD, 'plain');
console.log(`\npassed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
