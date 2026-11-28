// Where each of a prescriber's lines goes, and correcting it by hand.
//
// Why this exists. The imported file carries one destination per prescriber per
// line, and the app stored all of them — but the provider card only ever drew
// providers.sends_to_org, the rollup, which takes the largest share. The
// largest share is nearly always the in-house or hospital line, so the one
// line we could actually win was the one being hidden. A prescriber who sends
// one line to a competitor and everything else to a hospital showed only the
// hospital.
//
// Correcting it has to be possible from the field. The file is a quarter or
// more behind and a rep is told "we moved our IG in January" at the desk, so
// a hand-set row outranks the next import — see the set_by_hand column and the upsert
// in api.js. Volumes are never hand-set: nobody at a front desk knows their
// own claim count, and a wrong one quietly reorders the whole site list.

const express = require('express');
const { words: W } = require('../terms');
const db = require('./../db');
const { requireAuth, requirePermission } = require('../auth');
const { guardIds } = require('../params');
const { classifyOrg } = require('../normalize');
const nophi = require('../nophi');

const router = express.Router();
guardIds(router);

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

const MAX_ORG = 160;
const MAX_NOTE = 400;

// A share is a fraction. People type both "38" and "0.38" and mean the same
// thing, so read either and store the fraction. Blank means "we don't know
// how much", which is different from zero and has to stay null.
function share(v) {
  if (v === '' || v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return undefined;     // undefined = reject
  if (n > 100) return undefined;
  return n > 1 ? n / 100 : n;
}

const text = (v, max) => {
  const s = String(v == null ? '' : v).trim().replace(/\s+/g, ' ');
  return s ? s.slice(0, max) : null;
};

// Every line this prescriber is on, with its own destination. Read-only, and
// the same shape the practice sheet already receives inside its providers
// array — this endpoint is for the edit panel, which reloads one prescriber
// after a save rather than the whole practice.
router.get('/providers/:id/lines', requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const who = await db.one('SELECT id, name, site_id FROM providers WHERE id = $1', [id]);
  if (!who) return res.status(404).json({ error: `No such ${W().contact}.` });

  const lines = await db.many(
    `SELECT t.code, t.name, pt.claims, pt.patients, pt.sends_to_org, pt.send_share,
            pt.org_category, pt.set_by_hand, pt.added_by_hand, pt.note, pt.set_at,
            u.name AS set_by_name
       FROM provider_therapies pt
       JOIN therapies t ON t.id = pt.therapy_id
       LEFT JOIN users u ON u.id = pt.set_by
      WHERE pt.provider_id = $1
      ORDER BY t.sort_order`, [id]);

  // The lines they are not on yet, so the panel can offer them without the
  // browser keeping its own copy of the therapy list.
  const spare = await db.many(
    `SELECT code, name FROM therapies
      WHERE active AND id NOT IN (SELECT therapy_id FROM provider_therapies WHERE provider_id = $1)
      ORDER BY sort_order`, [id]);

  res.json({ provider: who, lines, can_add: spare });
}));

// Correct where one line goes. Volumes are deliberately not accepted.
router.patch('/providers/:id/lines/:code', requireAuth, requirePermission('lines:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const code = String(req.params.code || '').toLowerCase();
    const b = req.body || {};

    const hit = nophi.first([b.sends_to_org, b.note]);
    if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });

    const pct = share(b.send_share);
    if (pct === undefined) {
      return res.status(400).json({ error: 'Share has to be a number between 0 and 100.' });
    }

    const t = await db.one('SELECT id FROM therapies WHERE code = $1', [code]);
    if (!t) return res.status(404).json({ error: 'No such line.' });

    const org = text(b.sends_to_org, MAX_ORG);
    const note = text(b.note, MAX_NOTE);

    // classifyOrg is the same function the importer uses, so a name typed here
    // is graded the same way as a name that arrived in a file — otherwise a
    // hand-entered "RIVAL BRAVO HEALTH INC" would score as 'unknown' and the
    // practice would quietly drop down the list.
    const out = await db.one(
      `UPDATE provider_therapies
          SET sends_to_org = $3, send_share = $4, org_category = $5, note = $6,
              set_by_hand = true, set_by = $7, set_at = now(), updated_at = now()
        WHERE provider_id = $1 AND therapy_id = $2
        RETURNING sends_to_org, send_share, org_category, note, set_at`,
      [id, t.id, org, pct, org ? classifyOrg(org) : 'unknown', note, req.user.id]);

    if (!out) return res.status(404).json({ error: `That ${W().contact} is not on this line.` });
    res.json({ ok: true, code, ...out, set_by_name: req.user.name });
  }));

// Put a prescriber on a line the file never had them on. Happens when a rep
// is told "he does our Product Y too" — the file only sees what was billed to
// Medicare, so a line with no fee-for-service volume is simply absent.
router.post('/providers/:id/lines', requireAuth, requirePermission('lines:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    const code = String(b.code || '').toLowerCase();

    const hit = nophi.first([b.sends_to_org, b.note]);
    if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });

    const pct = share(b.send_share);
    if (pct === undefined) {
      return res.status(400).json({ error: 'Share has to be a number between 0 and 100.' });
    }

    const who = await db.one('SELECT id FROM providers WHERE id = $1', [id]);
    if (!who) return res.status(404).json({ error: `No such ${W().contact}.` });
    const t = await db.one('SELECT id, code, name FROM therapies WHERE code = $1 AND active', [code]);
    if (!t) return res.status(404).json({ error: 'No such line.' });

    const org = text(b.sends_to_org, MAX_ORG);

    // claims and patients stay null: the file has no volume for this line
    // because there was none to see, and inventing one would move the
    // practice up the list on a number nobody measured.
    await db.query(
      `INSERT INTO provider_therapies
         (provider_id, therapy_id, sends_to_org, send_share, org_category, note,
          source, set_by_hand, added_by_hand, set_by, set_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,'by hand',true,true,$7,now(),now())
       ON CONFLICT (provider_id, therapy_id) DO NOTHING`,
      [id, t.id, org, pct, org ? classifyOrg(org) : 'unknown',
       text(b.note, MAX_NOTE), req.user.id]);

    res.json({ ok: true, code: t.code, name: t.name });
  }));

// ---- which patches matter, in order -------------------------------------
//
// Set by hand. The map's green-to-red says how much of a cluster has been
// visited; that answers "have we been" and not "does it matter", and
// nothing in the data settles the second one. So there is a list and
// somebody orders it.
//
// Most clusters stay unranked and that is the point: ranking all forty to
// get a colour would be a chore and everything after the first ten would
// be guesswork. Unranked sorts last and draws grey.

router.get('/clusters/ranked', requireAuth, wrap(async (req, res) => {
  const rows = await db.many(
    `SELECT cl.id, cl.label, cl.rank, cl.rank_note, cl.rank_at, cl.n_sites,
            u.name AS rank_by_name,
            count(s.id) FILTER (WHERE s.active)::int AS live_sites,
            count(s.id) FILTER (WHERE s.active AND s.tier = 'A')::int AS a_sites,
            max(v.checked_in_at) AS last_visit_at
       FROM clusters cl
       LEFT JOIN users u ON u.id = cl.rank_by
       LEFT JOIN sites s ON s.cluster_id = cl.id
       LEFT JOIN visits v ON v.site_id = s.id AND v.checked_in_at IS NOT NULL
      WHERE cl.active
      GROUP BY cl.id, u.name
      -- Ranked first in order, then the rest alphabetically. NULLS LAST is
      -- the whole ordering rule: an unranked cluster is not rank zero.
      ORDER BY cl.rank NULLS LAST, cl.label`,
  );
  const ranked = rows.filter((r) => r.rank != null).length;
  res.json({ clusters: rows, ranked, total: rows.length });
}));

// The whole order at once, not one cluster at a time. Dragging a row from
// tenth to second renumbers everything between, and sending that as nine
// separate requests means a half-applied order whenever one fails.
router.put('/clusters/ranked', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const order = Array.isArray(req.body && req.body.order) ? req.body.order : null;
    if (!order) return res.status(400).json({ error: 'Send the order as a list of cluster ids.' });
    if (order.length > 500) return res.status(400).json({ error: 'That is too many at once.' });

    const ids = order.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
    if (ids.length !== order.length) {
      return res.status(400).json({ error: 'That list has something in it that is not a cluster.' });
    }
    if (new Set(ids).size !== ids.length) {
      return res.status(400).json({ error: 'The same cluster appears twice in that order.' });
    }

    const known = await db.many('SELECT id FROM clusters WHERE active AND id = ANY($1::int[])', [ids]);
    if (known.length !== ids.length) {
      return res.status(400).json({ error: 'That order mentions a cluster that is no longer on the list.' });
    }

    await db.tx(async (client) => {
      // Everything not in the list goes back to unranked, so removing a
      // cluster from the order is just leaving it out.
      await client.query('UPDATE clusters SET rank = NULL WHERE active AND rank IS NOT NULL');
      for (let i = 0; i < ids.length; i += 1) {
        await client.query(
          `UPDATE clusters SET rank = $2, rank_by = $3, rank_at = now() WHERE id = $1`,
          [ids[i], i + 1, req.user.id]);
      }
    });
    res.json({ ok: true, ranked: ids.length });
  }));

// Why this one sits where it does.
router.patch('/clusters/:id/rank-note', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const hit = nophi.first([req.body && req.body.note]);
    if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });
    const note = text(req.body && req.body.note, 300);
    const out = await db.one(
      'UPDATE clusters SET rank_note = $2 WHERE id = $1 AND active RETURNING id, rank_note',
      [Number(req.params.id), note]);
    if (!out) return res.status(404).json({ error: 'No such cluster.' });
    res.json({ ok: true, ...out });
  }));

module.exports = router;
