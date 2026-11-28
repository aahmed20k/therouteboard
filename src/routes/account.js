// The account's own settings: the words it uses, its time zone, competitors,
// who to ring for help, the debrief's wording, and its product lines.
//
//   GET  /api/account.js            the words and lines, as a script every page loads
//   GET  /api/account               the same as JSON, plus what a manager edits
//   PUT  /api/account/labels        { office: {one, many}, contact: …, referral: …, product: … }
//   PUT  /api/account/timezone      { zone: "America/Chicago" | null }
//   PUT  /api/account/competitors   { names: [], words: [], hospital_words: [] }
//   PUT  /api/account/support       { name, role, tel }
//   PUT  /api/account/debrief       { questions: {}, options: {}, extra: [] }
//   PUT  /api/account/healthcare    { on: true | false }
//   POST /api/therapies             add a product line
//   PUT  /api/therapies/:code       edit one
//   DELETE /api/therapies/:code     remove one (switched off if anything uses it)

const express = require('express');
const db = require('../db');
const auth = require('../auth');
const account = require('../account');
const terms = require('../terms');
const zone = require('../zone');
const orgs = require('../orgs');
const lines = require('../lines');
const debriefwords = require('../debriefwords');
const opportunity = require('../opportunity');

const router = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const { requireAuth, requirePermission } = auth;
const manage = [requireAuth, requirePermission('settings:write')];

// Loaded before every page's own scripts, so the words are there to draw with.
// Never cached: it changes the moment a manager saves.
router.get('/account.js', wrap(async (req, res) => {
  await account.ensure();
  const body = JSON.stringify(account.view(!!req.user)).replace(/</g, '\\u003c');
  res.type('application/javascript')
    .set('Cache-Control', 'no-store')
    .send(`window.RB_ACCOUNT=${body};\n`);
}));

router.get('/account', requireAuth, wrap(async (req, res) => {
  await account.ensure();
  const out = account.view(true);
  if (auth.can(req.user.role, 'settings:write')) {
    const cur = account.current();
    out.competitors = cur.competitors || orgs.DEFAULTS;
    out.timezone_saved = cur.timezone || null;
    out.timezone_env = process.env.BUSINESS_TZ || null;
    out.debrief_defaults = debriefwords.DEFAULTS;
    out.label_defaults = terms.DEFAULTS;
  }
  res.json(out);
}));

router.put('/account/labels', ...manage, wrap(async (req, res) => {
  const r = terms.check(req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  await account.save('labels', r.value);
  res.json({ ok: true, labels: terms.get(), words: terms.words() });
}));

router.put('/account/timezone', ...manage, wrap(async (req, res) => {
  const raw = req.body && req.body.zone;
  const z = raw == null || String(raw).trim() === '' ? null : String(raw).trim();
  if (z && !zone.valid(z)) {
    return res.status(400).json({ error: `"${z}" is not a time zone this server knows. Use a name like America/Chicago.` });
  }
  await account.save('timezone', { zone: z });
  res.json({ ok: true, zone: zone.get() });
}));

router.put('/account/competitors', ...manage, wrap(async (req, res) => {
  const r = orgs.check(req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  await account.save('competitors', r.value);
  // Who holds each practice's business is graded at import and on the fly;
  // the stored roll-up is the one thing that has to be worked out again.
  const re = await opportunity.recompute();
  res.json({ ok: true, competitors: r.value, rescored: re.sites });
}));

router.put('/account/support', ...manage, wrap(async (req, res) => {
  const b = req.body || {};
  const t = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
  const value = { name: t(b.name, 80), role: t(b.role, 80), tel: t(b.tel, 30) };
  if (value.tel && !/^[0-9+().\s-]{7,}$/.test(value.tel)) {
    return res.status(400).json({ error: 'That does not look like a phone number.' });
  }
  await account.save('support', value);
  res.json({ ok: true, support: value });
}));

router.put('/account/debrief', ...manage, wrap(async (req, res) => {
  const r = debriefwords.check(req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  await account.save('debrief', r.value);
  res.json({ ok: true, debrief: r.value });
}));

// Healthcare mode shows the parts that only mean something for clinics.
router.put('/account/healthcare', ...manage, wrap(async (req, res) => {
  const on = !!(req.body && req.body.on);
  await account.save('healthcare', { on });
  res.json({ ok: true, on });
}));

// ------------------------------------------------------------ product lines --

const tidy = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const list = (v, max, each = 60) => (Array.isArray(v) ? v : String(v || '').split(/\n|,/))
  .map((x) => tidy(x, each)).filter(Boolean).slice(0, max);

function checkLine(b, existing) {
  const out = {};
  if (!existing || b.name !== undefined) {
    out.name = tidy(b.name, 60);
    if (!out.name) return { error: 'A product line needs a name.' };
  }
  if (b.label !== undefined) out.label = tidy(b.label, 40) || null;
  if (b.abbr !== undefined) out.abbr = tidy(b.abbr, 16) || null;
  if (b.aliases !== undefined) out.aliases = list(b.aliases, 30).map((a) => lines.slug(a)).filter((a) => a.length >= 2);
  if (b.markers !== undefined) out.markers = list(b.markers, 30).map((m) => m.toUpperCase());
  if (b.products !== undefined) out.products = list(b.products, 50, 80);
  if (b.active !== undefined) out.active = !!b.active;
  if (b.sort_order !== undefined) {
    const n = Number(b.sort_order);
    if (!Number.isFinite(n)) return { error: 'Order must be a number.' };
    out.sort_order = Math.round(n);
  }
  if (b.weight !== undefined) {
    const n = Number(b.weight);
    if (!Number.isFinite(n) || n < 0 || n > 10) return { error: 'Weight must be between 0 and 10.' };
    out.weight = Math.round(n * 100) / 100;
  }
  return { value: out };
}

const COLS = ['name', 'label', 'abbr', 'aliases', 'markers', 'products', 'active', 'sort_order', 'weight'];
const JSONB = new Set(['aliases', 'markers', 'products']);

router.post('/therapies', ...manage, wrap(async (req, res) => {
  const b = req.body || {};
  const r = checkLine(b, null);
  if (r.error) return res.status(400).json({ error: r.error });
  // The code is an internal key. Made from the name, unique, and never shown.
  let code = lines.slug(b.code || r.value.name).slice(0, 20) || 'line';
  if (/^\d/.test(code)) code = `l${code}`;
  const taken = new Set((await db.many('SELECT code FROM therapies')).map((x) => x.code));
  let n = 2; const stem = code;
  while (taken.has(code)) code = `${stem}${n++}`;
  if (r.value.sort_order === undefined) {
    const max = await db.one('SELECT COALESCE(max(sort_order), 0) AS m FROM therapies');
    r.value.sort_order = Number(max.m) + 10;
  }
  const cols = Object.keys(r.value);
  const row = await db.one(
    `INSERT INTO therapies (code, ${cols.join(', ')})
     VALUES ($1, ${cols.map((c, i) => (JSONB.has(c) ? `$${i + 2}::jsonb` : `$${i + 2}`)).join(', ')})
     RETURNING *`,
    [code, ...cols.map((c) => (JSONB.has(c) ? JSON.stringify(r.value[c]) : r.value[c]))]
  );
  await db.query('INSERT INTO cheat_sheets (therapy) VALUES ($1) ON CONFLICT (therapy) DO NOTHING', [code]);
  await account.load();
  res.status(201).json({ line: row });
}));

router.put('/therapies/:code', ...manage, wrap(async (req, res, next) => {
  const code = String(req.params.code);
  // 'weights' is the older bulk endpoint, mounted elsewhere; never a code here.
  if (code === 'weights') return next();
  const now = await db.one('SELECT * FROM therapies WHERE code = $1', [code]);
  if (!now) return res.status(404).json({ error: `No such ${terms.words().product}.` });
  const r = checkLine(req.body || {}, now);
  if (r.error) return res.status(400).json({ error: r.error });
  // The weight lives with the other priorities, in the therapy_weights
  // setting the Data screen already saves; the column is only a default.
  if (r.value.weight !== undefined) {
    const w = await db.getSetting('therapy_weights', {});
    w[code] = r.value.weight;
    await db.query(
      `INSERT INTO settings (key, value, updated_at) VALUES ('therapy_weights', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, [JSON.stringify(w)]);
    delete r.value.weight;
  }
  const cols = Object.keys(r.value).filter((c) => COLS.includes(c));
  const weightOnly = !cols.length && (req.body || {}).weight !== undefined;
  if (!cols.length && !weightOnly) return res.status(400).json({ error: 'Nothing to save.' });
  if (weightOnly) {
    const re = await opportunity.recompute();
    return res.json({ line: now, rescored: re.sites });
  }
  const row = await db.one(
    `UPDATE therapies SET ${cols.map((c, i) => `${c} = $${i + 2}${JSONB.has(c) ? '::jsonb' : ''}`).join(', ')}
      WHERE code = $1 RETURNING *`,
    [code, ...cols.map((c) => (JSONB.has(c) ? JSON.stringify(r.value[c]) : r.value[c]))]
  );
  await account.load();
  const rescore = (req.body || {}).weight !== undefined || cols.includes('active');
  const re = rescore ? await opportunity.recompute() : null;
  res.json({ line: row, rescored: re ? re.sites : 0 });
}));

router.delete('/therapies/:code', ...manage, wrap(async (req, res) => {
  const code = String(req.params.code);
  const now = await db.one('SELECT id FROM therapies WHERE code = $1', [code]);
  if (!now) return res.status(404).json({ error: `No such ${terms.words().product}.` });
  const used = await db.one(
    'SELECT count(*)::int AS n FROM provider_therapies WHERE therapy_id = $1', [now.id]
  );
  if (used.n > 0) {
    // History hangs off it, so it is switched off rather than deleted.
    await db.query('UPDATE therapies SET active = false WHERE id = $1', [now.id]);
    await account.load();
    await opportunity.recompute();
    return res.json({ ok: true, switched_off: true, in_use: used.n });
  }
  await db.query('DELETE FROM cheat_sheets WHERE therapy = $1', [code]);
  await db.query('DELETE FROM therapies WHERE id = $1', [now.id]);
  await account.load();
  res.json({ ok: true, deleted: true });
}));

module.exports = router;
