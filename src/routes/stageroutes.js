// Reading and overriding the stage.
//
// Its own file rather than another thousand lines in api.js. Writing the
// stage is not here at all: it happens inside the transaction that wrote the
// evidence — a debrief, a call, a referral — because a visit that saved and
// a stage that did not is a history with a hole in it. See src/stagestore.js.
//
// The one exception is the manager override below, which is a decision
// rather than evidence and so has nowhere else to live.

const express = require('express');
const { words: W } = require('../terms');
const db = require('./../db');
const stages = require('../stages');
const store = require('../stagestore');
const backfill = require('../backfillstages');
const { requireAuth, requirePermission } = require('../auth');
const { guardIds } = require('../params');
const nophi = require('../nophi');

const router = express.Router();
guardIds(router);   // a bad id is a 400, not a 500

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

// The vocabulary, so the browser does not keep its own copy of the labels.
router.get('/stages', requireAuth, (req, res) => res.json({
  stages: stages.STAGES,
  repeat_window_days: stages.REPEAT_WINDOW_DAYS,
  repeat_min: stages.REPEAT_MIN,
  lapsed_days: stages.LAPSED_DAYS,
  stall_visits: stages.STALL_VISITS,
  stall_cadences: stages.STALL_CADENCES,
}));

// One practice: where it is, what would move it, and what is booked.
router.get('/sites/:id/stage', requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const got = await store.facts(null, id);
  if (!got) return res.status(404).json({ error: `No such ${W().office}.` });
  const booked = await store.nextBooked(id);
  const stalled = stages.stalled(got.site, got.facts);
  const lapsed = stages.lapsed(got.site, got.facts);
  return res.json({
    stage: stages.clampStage(got.site.stage),
    label: stages.label(got.site.stage),
    since: got.site.stage_since,
    hold: got.site.stage_hold,
    hold_reason: got.site.stage_hold_reason,
    goal: stages.goal(got.site, booked),
    booked: booked || null,
    visits_since_stage: got.facts.visits_since_stage,
    missing_questions: stages.missingQuestions(got.site),
    stalled,
    lapsed,
  });
}));

// The history, newest first. Also the CSV, from the same rows, so the file
// and the screen can never disagree about what happened.
router.get('/sites/:id/stage/history', requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const rows = await store.history(id);
  if (String(req.query.format || '') !== 'csv') return res.json(rows);

  const site = await db.one('SELECT name FROM sites WHERE id = $1', [id]);
  const cell = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['When', 'From', 'To', 'Why', 'Who', 'Reason'];
  const body = rows.map((r) => [
    new Date(r.created_at).toISOString().slice(0, 10),
    r.from_stage == null ? '' : stages.label(r.from_stage),
    stages.label(r.to_stage),
    stages.CAUSE_WORDS[r.cause] || r.cause,
    r.who || '',
    r.reason || '',
  ].map(cell).join(','));
  const name = String((site && site.name) || 'practice').replace(/[^a-z0-9]+/gi, '-');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}-stage-history.csv"`);
  return res.send([head.join(','), ...body].join('\n'));
}));

// The four questions.
//
// One endpoint and one permission, rather than riding along with the phone
// intel. 'qual:write' is held by the rep, the caller and the manager —
// everybody who might be told the answer — and by nobody else. Reps do not
// have 'intel:write', and widening that to reach these four would also have
// handed them visit_policy, provider_days and do_not_call.
const QUESTIONS = {
  qual_in_house: { enum: ['none', 'some', 'all'], ask: 'Do they do it in-house: none, some or all.' },
  qual_in_house_drugs: { max: 300 },
  qual_chair_wait: { max: 120 },
  qual_sends_to: { enum: ['right', 'partly', 'wrong'], ask: 'Who they send to: right, partly or wrong.' },
  qual_sends_to_note: { max: 300 },
  qual_forced_out: { max: 300 },
};

router.patch('/sites/:id/questions', requireAuth, requirePermission('qual:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};

    const sets = {};
    for (const [field, rule] of Object.entries(QUESTIONS)) {
      if (!(field in b)) continue;
      const raw = b[field] == null ? '' : String(b[field]).trim();
      if (rule.enum) {
        const v = raw.toLowerCase();
        if (v && !rule.enum.includes(v)) return res.status(400).json({ error: rule.ask });
        sets[field] = v || null;
      } else {
        sets[field] = raw.slice(0, rule.max) || null;
      }
    }
    if (!Object.keys(sets).length) {
      return res.status(400).json({ error: 'Nothing to save.' });
    }
    // Free text about a practice, which is where somebody pastes a line out
    // of a fax without meaning to.
    const hit = nophi.first(Object.values(sets));
    if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });

    const out = await db.tx(async (client) => {
      const cols = Object.keys(sets);
      const params = [id, req.user.id, ...cols.map((c) => sets[c])];
      const assign = cols.map((c, i) => `${c} = $${i + 3}`);
      // When and by whom, the same way the phone intel carries it: a
      // two-year-old answer about chair waits is worth knowing is two years
      // old, and the practice sheet says so.
      assign.push('qual_at = now()', 'qual_by = $2', 'updated_at = now()');
      await client.query(`UPDATE sites SET ${assign.join(', ')} WHERE id = $1`, params);
      return store.apply(client, id, { cause: 'qualification', user_id: req.user.id });
    });

    const got = await store.facts(null, id);
    return res.json({
      saved: Object.keys(sets),
      qualified: got ? stages.isQualified(got.site) : false,
      missing: got ? stages.missingQuestions(got.site) : [],
      stage: got ? stages.clampStage(got.site.stage) : null,
      moved: out ? { from: out.from, to: out.to, label: stages.label(out.to) } : null,
    });
  }));

// A manager setting it by hand. The reason is required by src/stages.js, by
// a CHECK on the table, and again here — a history row that cannot say why
// is the one thing that makes the whole log worthless six months later.
router.post('/sites/:id/stage', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    const hit = nophi.first([b.reason]);
    if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });

    const out = await store.setByHand(id, b.stage, b.reason, req.user.id);
    if (!out.ok) return res.status(400).json({ error: out.error });
    return res.json({ ...out, label: stages.label(out.to) });
  }));

// Parking a practice, and letting it go again. Keeps whatever stage it
// earned: a practice that reached engaged and was then parked has not
// un-held three years of relationship.
router.post('/sites/:id/stage/hold', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const b = req.body || {};
    const hit = nophi.first([b.reason]);
    if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });

    const out = await store.setHold(Number(req.params.id), b.hold || null, b.reason, req.user.id);
    if (!out.ok) return res.status(400).json({ error: out.error });
    return res.json(out);
  }));

// The manager's row of counts, what moved this week, and the two flags.
router.get('/stages/summary', requireAuth, requirePermission('dashboard'),
  wrap(async (req, res) => {
    const days = Math.max(1, Math.min(90, Number(req.query.days) || 7));
    const [counts, moved, flags] = await Promise.all([
      store.counts(), store.movedUp(days), store.flagged(),
    ]);
    return res.json({
      ...counts,
      days,
      moved_up: moved,
      stalled: flags.stalled,
      lapsed: flags.lapsed,
    });
  }));

// Working out the stages from history, from the Manage screen.
//
// The same thing scripts/backfill-stages.js does, through the same module,
// because the person who owns this app does not use a terminal and a script
// only he cannot run is a script that never gets run.
//
// Two steps on purpose. The preview writes nothing and is what makes the
// apply safe to press: you see the counts, and the reason two columns read
// zero, before anything changes.
router.get('/stages/backfill/preview', requireAuth, requirePermission('import'),
  wrap(async (req, res) => {
    const p = await backfill.plan();
    delete p._planned;          // the whole table; the page draws fifteen rows
    return res.json(p);
  }));

router.post('/stages/backfill', requireAuth, requirePermission('import'),
  wrap(async (req, res) => res.json(await backfill.apply(req.user.id))));

// Advances credited to each person over a window, for Review.
router.get('/stages/by-person', requireAuth, requirePermission('dashboard'),
  wrap(async (req, res) => {
    const to = String(req.query.to || '').slice(0, 10) || null;
    const from = String(req.query.from || '').slice(0, 10) || null;
    if (!from || !to) return res.status(400).json({ error: 'from and to are required.' });
    const rows = await store.advancesByUser({ from, to });
    return res.json({ from, to, people: rows });
  }));

module.exports = router;
