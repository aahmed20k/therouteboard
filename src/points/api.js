// The points endpoints.
//
// Permissions are the ones core already has. No new permission is added to
// src/auth.js, because that would be a core change this feature's removal
// would have to undo — and because the questions map cleanly onto rights
// that already exist:
//
//   your own card      requireAuth, and only ever your own id
//   everybody's table  visits:read:all — a manager and an owner both have it
//   changing anything  settings:write — a manager only, which is what the
//                      spec asks for when it says the owner is read-only
//
// Nothing here is mounted at all when the feature is switched off; see
// index.js.

const express = require('express');
const { words: W } = require('../terms');
const db = require('../db');
const { requireAuth, requirePermission } = require('../auth');
const store = require('./store');
const rules = require('./rules');
const preview = require('./preview');
const { businessTz } = require('../clock');

const router = express.Router();

// Same wrapper the core routers use: an async handler that throws reaches
// the error middleware instead of hanging the request.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const fence = async () => (await db.getSetting('geofence', { verified_meters: 250 }))
  .verified_meters;

// --------------------------------------------- what this visit will earn ---
//
// For the Save button in the debrief, so it can say "+20 pts" and be right.
//
// Every answer to "who did you get in front of" is priced in one reply, not
// one request per tap: the rep is on a phone, in a car park, and a round trip
// between tapping a button and the button's label changing is the kind of lag
// that makes a screen feel broken. Four small numbers cost nothing to send.
//
// Only your own visit, and only while it is yours to finish. A manager has
// the Review screens for everybody else's.
router.get('/points/preview/visit/:id', requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const own = await db.one('SELECT user_id FROM visits WHERE id = $1', [id]);
  if (!own) return res.status(404).json({ error: 'No such visit.' });
  if (own.user_id !== req.user.id) {
    return res.status(403).json({ error: 'That is not your visit.' });
  }

  const asked = req.query.met_who ? String(req.query.met_who) : null;
  const one = await preview.forVisit(id, asked);
  if (!one) return res.status(404).json({ error: 'No such visit.' });

  // The four the form offers. "nobody" is not among them: a closed door is
  // logged through its own button and earns nothing by definition.
  const by = {};
  for (const w of ['prescriber', 'coordinator', 'office_manager', 'front_desk']) {
    const p = await preview.forVisit(id, w);
    by[w] = { total: p.total, bits: p.bits, skipped: p.skipped };
  }
  return res.json({ ...one, by_met_who: by });
}));

// Who a referral logged now would credit. Intake only — it is their screen
// and their decision to correct.
router.get('/points/preview/referral', requireAuth, requirePermission('referrals:write'),
  wrap(async (req, res) => {
    const siteId = Number(req.query.site_id);
    if (!siteId) return res.status(400).json({ error: `Which ${W().office}?` });
    res.json(await preview.forReferral(siteId, String(req.query.date || '')));
  }));

// ----------------------------------------------------------- my own card ---

router.get('/points/me', requireAuth, wrap(async (req, res) => {
  const [total, gate, streaks] = await Promise.all([
    store.totalFor(req.user.id),
    store.gateFor(req.user.id, await fence()),
    streaksFor(req.user.id),
  ]);
  const threshold = (await db.getSetting('points', { gate_rate: 0.8 })).gate_rate;
  // A caller's week is made of different things from a rep's, so the card
  // gets a block of its own rather than being shown a gate about planned
  // stops it will never have. Only fetched for somebody who makes calls:
  // three more queries on a rep's route screen for figures that would all
  // read zero is three queries wasted on a phone connection.
  const caller = CAN_CALL.has(req.user.role) ? await callerFigures(req.user.id) : null;
  res.json({
    user_id: req.user.id,
    role: req.user.role,
    ...total,
    gate: { ...gate, needed: threshold, qualifies: gate.rate != null && gate.rate >= threshold },
    streaks,
    caller,
  });
}));

const CAN_CALL = new Set(['caller', 'manager', 'owner']);

/**
 * What a caller's week is actually made of.
 *
 * Three figures a rep's card has no equivalent of:
 *
 *   accuracy   — of the practices this caller qualified and a rep then
 *                visited, how many held up. The rep answers "was the
 *                caller's info right" on the debrief, and this is the only
 *                place that answer goes. Without it the question is one more
 *                box on a form nobody sees the point of.
 *   waiting    — practices this caller has qualified that no rep has been to
 *                yet. Not a reproach: it is the pile of work a caller has
 *                already done, waiting on somebody else, and it is the
 *                honest answer to "what did all that calling achieve".
 *   callbacks  — call backs promised and kept, counted backwards until one
 *                was missed. A caller who says "I'll ring you Tuesday at
 *                two" and does is the whole job.
 *
 * All worked out when asked rather than stored. These are cheap, and a
 * stored figure is a figure that can be wrong.
 */
async function callerFigures(userId) {
  const r = await db.one(
    `WITH mine AS (
       -- The visits where this caller's work was the work being judged: the
       -- rep answered the caller-info question, and the last call at that
       -- practice before the visit was this caller's.
       SELECT v.id, v.caller_info
         FROM visits v
        WHERE v.status = 'complete'
          AND v.caller_info IS NOT NULL
          AND v.checked_in_at >= CURRENT_DATE - 90
          AND (SELECT c.user_id FROM calls c
                WHERE c.site_id = v.site_id
                  AND c.called_at < v.checked_in_at
                  AND c.outcome IN ('reached', 'gatekeeper')
                ORDER BY c.called_at DESC LIMIT 1) = $1
     )
     SELECT
       (SELECT count(*)::int FROM mine) AS judged,
       -- 'right' / 'partly' / 'wrong', the vocabulary in src/debriefform.js.
       -- "Partly" is neither: counted as judged, so it is in the denominator,
       -- but not as held up. A caller whose contact name was right and whose
       -- provider days were out by a day has not got it right.
       (SELECT count(*)::int FROM mine WHERE caller_info = 'right') AS held_up,
       (SELECT count(*)::int FROM mine WHERE caller_info = 'wrong') AS wrong,
       -- Qualified by this caller, and nobody has been yet. "Qualified" is
       -- the app's own test, not a second one invented here: a name, a way
       -- to reach them, and the days the prescribers are in.
       (SELECT count(*)::int FROM sites s
         WHERE s.active AND s.lead = 'lead'
           AND s.referral_contact IS NOT NULL
           AND s.provider_days IS NOT NULL
           AND EXISTS (SELECT 1 FROM calls c
                        WHERE c.site_id = s.id AND c.user_id = $1
                          AND c.outcome IN ('reached', 'gatekeeper'))
           AND NOT EXISTS (SELECT 1 FROM visits v
                            WHERE v.site_id = s.id AND v.status = 'complete'
                              AND v.checked_in_at >= (
                                SELECT min(c2.called_at) FROM calls c2
                                 WHERE c2.site_id = s.id AND c2.user_id = $1))
       ) AS waiting`,
    [userId],
  );

  // Call backs, newest first, each with whether it was kept. Kept means a
  // call to that practice at or after the hour promised and before the end of
  // the next day — ringing back a week late is not keeping a promise, and
  // ringing back an hour early is.
  const backs = await db.many(
    `SELECT c.id, c.site_id,
            COALESCE(c.callback_at, (c.callback_on + time '09:00') AT TIME ZONE $2) AS due,
            EXISTS (
              SELECT 1 FROM calls c2
               WHERE c2.site_id = c.site_id
                 AND c2.id <> c.id
                 AND c2.called_at >= COALESCE(c.callback_at,
                       (c.callback_on + time '09:00') AT TIME ZONE $2) - interval '1 hour'
                 AND c2.called_at < COALESCE(c.callback_at,
                       (c.callback_on + time '09:00') AT TIME ZONE $2) + interval '36 hours'
            ) AS kept
       FROM calls c
      WHERE c.user_id = $1
        AND (c.callback_at IS NOT NULL OR c.callback_on IS NOT NULL)
        -- Only ones whose hour has come. A call back promised for Friday is
        -- not a broken promise on Wednesday, and counting it as one would
        -- make the streak drop every time somebody booked one.
        AND COALESCE(c.callback_at, (c.callback_on + time '09:00') AT TIME ZONE $2) < now()
      ORDER BY due DESC
      LIMIT 60`,
    [userId, businessTz()],
  );
  let kept = 0;
  for (const b of backs) { if (!b.kept) break; kept += 1; }

  const judged = r ? r.judged : 0;
  return {
    judged,
    held_up: r ? r.held_up : 0,
    wrong: r ? r.wrong : 0,
    accuracy: judged ? (r.held_up / judged) : null,
    waiting: r ? r.waiting : 0,
    callbacks_kept: kept,
    callbacks_judged: backs.length,
  };
}

// --------------------------------------------------------- my own week ---
//
// Every line behind this week's number, including the ones worth nothing.
//
// A ledger alone cannot answer "why is my week low", because the answer is
// usually a visit that earned nothing and so has no ledger row. Three
// stops, two of them four minutes long, reads as one line and a shrug. So
// the unverified visits are listed too, at zero, with the reason — which is
// the only version of this screen that teaches anybody anything.
router.get('/points/me/week', requireAuth, wrap(async (req, res) => {
  const f = await fence();
  const earned = await store.ledgerFor(req.user.id, { days: 7, limit: 200 });

  const duds = await db.many(
    `SELECT v.id, v.checked_in_at::date::text AS occurred_on, s.name AS site_name,
            v.duration_seconds, v.meters_from_site, v.debrief
       FROM visits v JOIN sites s ON s.id = v.site_id
      WHERE v.user_id = $1 AND v.status = 'complete'
        AND v.checked_in_at >= CURRENT_DATE - 7
        AND NOT EXISTS (SELECT 1 FROM pts_ledger l
                         WHERE l.source_type = 'visit' AND l.source_id = v.id
                           AND l.rule_key = 'visit_verified' AND l.points > 0)
      ORDER BY v.checked_in_at DESC`,
    [req.user.id],
  );

  // The same verdict the award used, so the reason on screen is the reason
  // it was not paid rather than a second guess at it.
  const lines = earned.map((l) => ({
    occurred_on: l.occurred_on,
    label: l.label || l.rule_key,
    site_name: l.site_name,
    points: l.points,
    why: null,
  })).concat(duds.map((v) => ({
    occurred_on: v.occurred_on,
    label: 'Visit',
    site_name: v.site_name,
    points: 0,
    why: rules.forVisit({
      duration_seconds: v.duration_seconds,
      meters_from_site: v.meters_from_site,
      debrief: v.debrief,
      fence_meters: f,
    }).why.join(', ') || 'not verified',
  })));
  lines.sort((a, b) => String(b.occurred_on).localeCompare(String(a.occurred_on)));

  res.json({ lines, week_total: lines.reduce((n, l) => n + (l.points || 0), 0) });
}));

/**
 * Two streaks, both counted backwards from today until they break.
 *
 * Days with full route adherence, and weeks with at least one referral
 * credited. Computed rather than stored: a stored streak is a number that
 * can be wrong, and this is cheap.
 */
async function streaksFor(userId) {
  const days = await db.many(
    `SELECT DISTINCT occurred_on::text AS d FROM pts_ledger
      WHERE user_id = $1 AND rule_key = 'route_adherence' AND points > 0
      ORDER BY d DESC LIMIT 90`,
    [userId],
  );
  // Only working days count, so a Monday after a clean Friday continues the
  // run. Without this every streak dies at the weekend and the number means
  // nothing.
  const planned = await db.many(
    `SELECT DISTINCT p.plan_date::text AS d FROM day_plans p
      WHERE p.user_id = $1 AND p.plan_date <= CURRENT_DATE
      ORDER BY d DESC LIMIT 90`,
    [userId],
  );
  const hit = new Set(days.map((r) => r.d));
  let run = 0;
  for (const p of planned) {
    if (!hit.has(p.d)) break;
    run += 1;
  }
  // Consecutive weeks with at least one credited referral, counted back from
  // this week. Walked in JavaScript rather than SQL because "consecutive" is
  // a loop, and the clever single-query version I wrote first was both wrong
  // and unreadable.
  //
  // The current week counts as unbroken whether or not anything has arrived
  // yet: on a Monday morning nobody has a referral this week, and telling
  // somebody their eight-week run ended over the weekend would be a lie.
  const weeks = await db.many(
    `SELECT DISTINCT date_trunc('week', occurred_on)::date::text AS wk
       FROM pts_ledger
      WHERE user_id = $1 AND rule_key = 'referral_received' AND points > 0
      ORDER BY wk DESC LIMIT 104`,
    [userId],
  );
  const got = new Set(weeks.map((r) => r.wk));
  const monday = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  let streak = 0;
  const cursor = new Date(monday);
  if (!got.has(cursor.toISOString().slice(0, 10))) {
    cursor.setUTCDate(cursor.getUTCDate() - 7);   // this week is not a break
  }
  while (got.has(cursor.toISOString().slice(0, 10))) {
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 7);
  }
  return { adherence_days: run, referral_weeks: streak };
}

// ------------------------------------------------------- everybody's table ---

router.get('/points/standings', requireAuth, requirePermission('visits:read:all'),
  wrap(async (req, res) => {
    const f = await fence();
    const rows = await store.standings();
    const threshold = (await db.getSetting('points', { gate_rate: 0.8 })).gate_rate;
    const out = [];
    for (const r of rows) {
      const gate = await store.gateFor(r.user_id, f);
      out.push({
        ...r,
        gate: {
          ...gate,
          needed: threshold,
          qualifies: gate.rate != null && gate.rate >= threshold,
        },
      });
    }
    res.json({ people: out, gate_rate: threshold });
  }));

router.get('/points/person/:id', requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  // Your own, or anybody's if you are allowed to see everybody's work.
  if (id !== req.user.id
      && !require('../auth').can(req.user.role, 'visits:read:all')) {
    return res.status(403).json({ error: 'You can only see your own.' });
  }
  const person = await db.one('SELECT id, name, role FROM users WHERE id = $1', [id]);
  if (!person) return res.status(404).json({ error: 'No such person.' });
  // A window, because a ledger with a year in it is a wall nobody reads.
  const days = Math.max(1, Math.min(3650, Number(req.query.days) || 30));
  const [total, ledger, gate] = await Promise.all([
    store.totalFor(id),
    store.ledgerFor(id, { limit: Number(req.query.limit) || 500, days }),
    store.gateFor(id, await fence()),
  ]);
  return res.json({ person, ...total, gate, ledger, days });
}));

// --------------------------------------------------------------- changing ---

router.post('/points/adjust', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    const b = req.body || {};
    const out = await store.adjust({
      userId: Number(b.user_id),
      points: b.points,
      note: b.note,
      by: req.user.id,
    });
    if (!out.ok) return res.status(400).json({ error: out.why });
    return res.status(201).json(out.row);
  }));

router.get('/points/rules', requireAuth, requirePermission('visits:read:all'),
  wrap(async (req, res) => {
    const all = await store.rules({ fresh: true });
    const levels = await db.many('SELECT * FROM pts_levels ORDER BY min_points');
    res.json({ rules: Object.values(all).sort((a, b) => a.rule_key.localeCompare(b.rule_key)), levels });
  }));

router.patch('/points/rules/:key', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    const b = req.body || {};
    const row = await store.setRule(req.params.key, {
      points: b.points === undefined ? null : Number(b.points),
      active: b.active === undefined ? null : !!b.active,
      daily_cap: b.daily_cap,
    }, req.user.id);
    if (!row) return res.status(404).json({ error: 'No such rule.' });
    // Said plainly on the screen too, because it is the question somebody
    // always asks after changing a value.
    return res.json({ ...row, note_to_user: 'Applies from now on. Nothing already awarded changes.' });
  }));

router.put('/points/levels', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    const levels = Array.isArray((req.body || {}).levels) ? req.body.levels : null;
    if (!levels) return res.status(400).json({ error: 'Send a list of levels.' });
    await db.tx(async (client) => {
      await client.query('DELETE FROM pts_levels');
      for (const l of levels.slice(0, 20)) {
        await client.query(
          'INSERT INTO pts_levels (name, min_points, perk_label) VALUES ($1,$2,$3) '
          + 'ON CONFLICT (min_points) DO NOTHING',
          [String(l.name || '').slice(0, 60) || 'Level',
            Math.max(0, Number(l.min_points) || 0),
            l.perk_label ? String(l.perk_label).slice(0, 120) : null],
        );
      }
    });
    return res.json({ levels: await db.many('SELECT * FROM pts_levels ORDER BY min_points') });
  }));

// --------------------------------------------------------------- the map ---

/**
 * How warm each practice is, for the territory layer.
 *
 * Derived on read from core tables. Nothing is stored, so the layer can never
 * be stale and deleting this feature takes nothing with it.
 */
router.get('/points/territory', requireAuth, requirePermission('plan:read:all'),
  wrap(async (req, res) => {
    const f = await fence();
    const rows = await db.many(
      `SELECT s.id, s.name, s.lat, s.lng,
         CASE
           WHEN EXISTS (SELECT 1 FROM referrals r
                         WHERE r.site_id = s.id
                           AND r.received_date > CURRENT_DATE - 90)        THEN 'referring'
           WHEN EXISTS (SELECT 1 FROM site_contacts c
                         WHERE c.site_id = s.id AND c.role IS NOT NULL)    THEN 'engaged'
           WHEN EXISTS (SELECT 1 FROM visits v
                         WHERE v.site_id = s.id AND v.status = 'complete'
                           AND v.meters_from_site <= $1
                           AND v.checked_in_at > now() - interval '60 days') THEN 'warm'
           ELSE 'cold'
         END AS state
       FROM sites s
      WHERE s.active AND s.lat IS NOT NULL AND s.lng IS NOT NULL`,
      [f],
    );
    res.json({ sites: rows });
  }));

// ------------------------------------------------------- the team summary ---

router.get('/points/team', requireAuth, requirePermission('dashboard'),
  wrap(async (req, res) => {
    const target = (await db.getSetting('points', { monthly_referrals: 11 })).monthly_referrals;
    const r = await db.one(
      `SELECT COALESCE(SUM(points), 0)::int AS points,
              COALESCE(COUNT(*) FILTER (WHERE rule_key = 'referral_received'
                                          AND points > 0), 0)::int AS credited
         FROM pts_ledger WHERE occurred_on >= date_trunc('month', CURRENT_DATE)`,
    );
    const all = await db.one(
      `SELECT count(*)::int AS n FROM referrals
        WHERE received_date >= date_trunc('month', CURRENT_DATE)`,
    );
    res.json({
      points: r ? r.points : 0,
      credited: r ? r.credited : 0,
      referrals: all ? all.n : 0,
      target,
    });
  }));

module.exports = router;
