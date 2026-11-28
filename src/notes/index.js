// Notes on the app itself: a removable add-on.
//
// One mount line in src/server.js, everything else in this folder. Off unless
// NOTES_ENABLED is set on, and off means absent — no routes, no script, no
// button. Notes already written are kept. See REMOVAL.md beside this file.
//
// Written to the same contract as the other optional modules, and for the
// same reason: a tool for collecting feedback about the app is scaffolding,
// not product. It should come out cleanly the day it stops being useful.

const express = require('express');
const db = require('../db');
const assets = require('../assets');
const { requireAuth, requirePermission } = require('../auth');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
// Default OFF, asked for 2026-11-22. It was default on so that a deploy
// carrying the code with no variable set could not be mistaken for a deploy
// without it — a fair argument while the add-on was earning its place, and
// not one worth a button on the screen now that it is not wanted.
//
// Off means absent: no routes, no script, no button, nothing in the markup.
// Nothing is deleted. Every note already written is still in nte_notes, and
// NOTES_ENABLED=1 brings the whole thing back with them intact. The full
// removal, tables and all, is the checklist in REMOVAL.md beside this file.
const envYes = (v) => /^(1|true|yes|on)$/i.test(String(v || '').trim());
// Off, full stop, and NOTES_ENABLED is deliberately not consulted.
//
// Flipping the default was not enough on its own: if NOTES_ENABLED is still
// set to 1 in the Render dashboard from when this was being built, an
// explicit variable beats a default and the button comes back on every
// deploy. Asking him to go and find it is a worse answer than this line.
//
// To bring it back: return envYes(process.env.NOTES_ENABLED) here, and set
// the variable. Nothing has been deleted — every note is still in nte_notes.
const envOn = () => false && envYes(process.env.NOTES_ENABLED);

let live = false;
const enabled = () => live;

const text = (v, max) => {
  const t = String(v == null ? '' : v).trim();
  return t ? t.slice(0, max) : null;
};

const router = express.Router();

// Managers and owners. A caller or a rep marking up the app is not the point
// of this — they have a manager to tell, and a shared list that anybody can
// write to is a list nobody reads.
const CAN_SEE = 'visits:read:all';
const CAN_EDIT = 'settings:write';

router.get('/notes', requireAuth, requirePermission(CAN_SEE), wrap(async (req, res) => {
  const all = String(req.query.all || '') === '1';
  const rows = await db.many(
    `SELECT n.*, u.name AS who, d.name AS closed_by
       FROM nte_notes n
       LEFT JOIN users u ON u.id = n.created_by
       LEFT JOIN users d ON d.id = n.done_by
      WHERE ($1::boolean OR n.status = 'open')
      ORDER BY n.status, n.created_at DESC
      LIMIT 500`,
    [all],
  );
  res.json({
    notes: rows,
    open: rows.filter((r) => r.status === 'open').length,
  });
}));

router.post('/notes', requireAuth, requirePermission(CAN_SEE), wrap(async (req, res) => {
  const b = req.body || {};
  const note = text(b.note, 2000);
  if (!note) return res.status(400).json({ error: 'Say what is wrong with it.' });
  // The path only. A note about the Points tab should not read as being
  // about a particular person's ledger.
  const page = (text(b.page, 200) || '/').split('?')[0].split('#')[0];
  const row = await db.one(
    `INSERT INTO nte_notes (page, selector, label, note, viewport, created_by)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [page, text(b.selector, 400), text(b.label, 300), note,
      Number.isFinite(Number(b.viewport)) ? Math.round(Number(b.viewport)) : null,
      req.user.id],
  );
  return res.status(201).json(row);
}));

router.patch('/notes/:id', requireAuth, requirePermission(CAN_SEE), wrap(async (req, res) => {
  const b = req.body || {};
  const done = b.status === 'done';
  const row = await db.one(
    `UPDATE nte_notes
        SET status = $2,
            done_at = CASE WHEN $2 = 'done' THEN now() END,
            -- $3::int, not $3. With NULL on the other branch Postgres has
            -- nothing to infer the parameter's type from and settles on
            -- text, then refuses to put text in an integer column.
            done_by = CASE WHEN $2 = 'done' THEN $3::int END,
            note = COALESCE($4, note)
      WHERE id = $1 RETURNING *`,
    [Number(req.params.id), done ? 'done' : 'open', req.user.id, text(b.note, 2000)],
  );
  if (!row) return res.status(404).json({ error: 'No such note.' });
  return res.json(row);
}));

router.delete('/notes/:id', requireAuth, requirePermission(CAN_EDIT), wrap(async (req, res) => {
  await db.query('DELETE FROM nte_notes WHERE id = $1', [Number(req.params.id)]);
  res.json({ ok: true });
}));

/**
 * Every open note, as text to paste into a chat.
 *
 * This is the whole point of the feature, so it is a server endpoint rather
 * than something assembled in the browser: the format is the deliverable and
 * it should be the same wherever it is copied from.
 *
 * Grouped by page, because that is how the work gets done — whoever picks it
 * up opens one screen and fixes everything on it.
 */
router.get('/notes/export', requireAuth, requirePermission(CAN_SEE),
  wrap(async (req, res) => {
    const rows = await db.many(
      `SELECT n.*, u.name AS who FROM nte_notes n
         LEFT JOIN users u ON u.id = n.created_by
        WHERE n.status = 'open' ORDER BY n.page, n.created_at`,
    );
    // JSON, not text/plain: the app's fetch helper parses every response as
    // JSON and would hand back a plain-text body as if it were an error.
    if (!rows.length) return res.json({ text: 'No open notes.', count: 0 });
    const byPage = {};
    for (const r of rows) (byPage[r.page] = byPage[r.page] || []).push(r);

    const out = [`${rows.length} note${rows.length === 1 ? '' : 's'} on Route Board`, ''];
    for (const [page, list] of Object.entries(byPage)) {
      out.push(`## ${page}`, '');
      for (const n of list) {
        out.push(`**${n.label ? `"${n.label}"` : 'On this page'}**`);
        out.push(n.note);
        const where = [
          n.selector ? `\`${n.selector}\`` : null,
          n.viewport ? `${n.viewport}px wide` : null,
          n.who || null,
        ].filter(Boolean).join(' · ');
        if (where) out.push(`<sub>${where}</sub>`);
        out.push('');
      }
    }
    return res.json({ text: out.join('\n'), count: rows.length });
  }));

function mount(app) {
  if (!envOn()) return Promise.resolve({ on: false, why: 'off by default — set NOTES_ENABLED=1 to bring it back' });

  // Mounted synchronously, before server.js lays down its catch-all 404 —
  // a router added when the async part finishes would sit after it and
  // every /api/notes request would 404 whatever the flag said.
  app.use('/api', (req, res, next) => (live ? router(req, res, next) : next()));

  return (async () => {
    let setting = {};
    try {
      setting = await db.getSetting('notes', {});
    } catch (e) {
      return { on: false, why: `settings unreadable: ${e.message}` };
    }
    if (setting.on === false) return { on: false, why: 'switched off in Manage' };
    try {
      await db.query('SELECT 1 FROM nte_notes LIMIT 1');
    } catch (e) {
      console.error(`[notes] not starting: ${e.message}`);
      return { on: false, why: 'migration 003_notes has not been run' };
    }
    assets.extra('/static/css/notes.css');
    assets.extra('/static/js/notes.js');
    live = true;
    return { on: true };
  })();
}

module.exports = { mount, enabled, envOn };
