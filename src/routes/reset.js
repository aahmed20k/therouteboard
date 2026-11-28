// Clearing out test data.
//
// Every app like this accumulates a few weeks of junk before it goes live:
// routes built to see whether routes work, visits logged from a desk chair,
// calls to practices nobody rang. None of it should survive into the real
// numbers, and on a hosted database there is no shell to clean it up from.
//
// So it is a feature, built the way the importer is built: you see exactly
// what would go before anything goes.
//
// Three rules it does not bend:
//   - it never touches users, settings or therapy weights, because deleting
//     those is how you lock yourself out of your own app
//   - the site list is a separate choice from the activity on it. Clearing
//     the test visits is routine; throwing away a 240-site import is not.
//   - it is a manager's button alone. An owner reads the numbers; they do not
//     get to delete the thing they are reading.
//
//   GET  /api/reset/preview   what is there, by group
//   POST /api/reset           clear the named groups

const express = require('express');
const { words: W } = require('../terms');
const db = require('../db');
const auth = require('../auth');

const router = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const { requireAuth, requirePermission } = auth;

// The phrase the manager has to type. Short enough to type, deliberate enough
// that nobody does it by accident.
const CONFIRM = 'RESET';

// Order matters: children before parents, so nothing relies on a cascade we
// did not ask for. Each group is independent — clearing calls leaves the
// visits alone.
const GROUPS = {
  field: {
    label: 'Visits and routes',
    detail: 'Every logged visit and debrief, every route ever built, and the location trail.',
    count: `SELECT (SELECT count(*) FROM visits)
                 + (SELECT count(*) FROM day_plans)
                 + (SELECT count(*) FROM route_pings)
                 + (SELECT count(*) FROM rep_positions) AS n`,
    parts: [
      ['route_pings', 'DELETE FROM route_pings'],
      ['visits', 'DELETE FROM visits'],
      ['plan_stops', 'DELETE FROM plan_stops'],
      // A day that no longer exists cannot still be acknowledged.
      ['plan_acks', 'DELETE FROM plan_acks'],
      ['day_plans', 'DELETE FROM day_plans'],
      ['rep_positions', 'DELETE FROM rep_positions'],
    ],
  },
  calls: {
    label: 'Calls',
    get detail() { return `The call log. What those calls established about each ${W().office} is separate, below.`; },
    count: 'SELECT count(*) AS n FROM calls',
    parts: [['calls', 'DELETE FROM calls']],
  },
  // Everything on a practice that a call or a visit put there, as opposed to
  // the import. The lead marks belong here: they are the coloured edge in the
  // site list, they come off a call or a debrief, and leaving them standing
  // after the calls and visits behind them have been deleted is how a cleared
  // app still looks like it knows something. Same for the never-answers flag —
  // its three unanswered calls are gone, so it has nothing left to stand on.
  intel: {
    get label() { return `What calls and visits recorded about ${W().offices}`; },
    get detail() { return `Who to ask for, whether they see reps, best window, ${W().contact} days, `
      + `do-not-call flags, confirmed names and ${W().offices} taken off the call list `
      + '— all back to unknown. The prospect marks are separate, below.'; },
    count: `SELECT count(*) AS n FROM sites
             WHERE intel_verified_at IS NOT NULL OR referral_contact IS NOT NULL
                OR best_window IS NOT NULL OR do_not_call OR name_verified
                OR discovery_flagged_at IS NOT NULL
                OR visit_policy <> 'unknown'`,
    parts: [['sites', `UPDATE sites SET
      visit_policy = 'unknown', referral_contact = NULL, referral_contact_role = NULL,
      provider_days = '[]'::jsonb, intel_note = NULL, intel_verified_at = NULL,
      intel_by = NULL, do_not_call = false, best_window = NULL, name_verified = false,
      discovery_flagged_at = NULL, discovery_flag_tries = NULL,
      discovery_cleared_at = NULL, discovery_cleared_by = NULL,
      updated_at = now()
      WHERE intel_verified_at IS NOT NULL OR referral_contact IS NOT NULL
         OR best_window IS NOT NULL OR do_not_call OR name_verified
         OR discovery_flagged_at IS NOT NULL
         OR discovery_cleared_at IS NOT NULL
         OR visit_policy <> 'unknown'`]],
  },
  // The coloured edge in the site list, and the one people ask about: a
  // green or amber bar appears next to a practice, nothing on the screen says
  // what it means, and clearing the calls and visits behind it left it
  // standing. It is its own line here so it can be named and cleared on its
  // own.
  leads: {
    label: 'Worth-a-visit and warm marks',
    get detail() { return `The green and amber edges in the site list, and any ${W().office} a rep recorded `
      + 'as having a patient for us. Green is worth a visit, amber is interest with '
      + 'nothing to send yet. All of it comes off a call or a visit, never the import.'; },
    count: `SELECT count(*) AS n FROM sites
             WHERE lead <> 'none' OR expects_referral_at IS NOT NULL`,
    // expects_referral_at goes with them. It is the same kind of mark, set by
    // the same debrief, and leaving it behind would have the Stuck list
    // saying a practice promised a referral months after the evidence for it
    // was cleared.
    parts: [['sites', `UPDATE sites SET lead = 'none', lead_at = NULL, lead_by = NULL,
      lead_note = NULL, expects_referral_at = NULL, expects_referral_by = NULL,
      updated_at = now()
      WHERE lead <> 'none' OR expects_referral_at IS NOT NULL`]],
  },
  // Messages go with their conversations; the room itself is remade the next
  // time anybody opens the screen, so nobody is left with nowhere to talk.
  messages: {
    label: 'Messages',
    get detail() { return `Every message, every ${W().office} thread and every direct one. The room stays, `
      + 'empty. Nothing here is recoverable.'; },
    count: 'SELECT count(*) AS n FROM messages',
    parts: [
      ['messages', 'DELETE FROM messages'],
      ['message_reads', 'DELETE FROM message_reads'],
      ['conversations', "DELETE FROM conversations WHERE kind <> 'room'"],
      ['conversations', 'UPDATE conversations SET last_message_at = NULL'],
      // Leave somewhere to talk. Clearing the messages must not end with a
      // messages screen that opens on nothing at all.
      ['conversations', `INSERT INTO conversations (kind, title)
        SELECT 'room', 'Everyone'
         WHERE NOT EXISTS (SELECT 1 FROM conversations WHERE kind = 'room')`],
    ],
  },
  referrals: {
    get label() { return `${W().Referrals}`; },
    detail: 'Everything logged on the intake screen.',
    count: 'SELECT count(*) AS n FROM referrals',
    parts: [['referrals', 'DELETE FROM referrals']],
  },
  contacts: {
    label: 'Site contacts',
    get detail() { return `People added to ${W().offices} by reps and callers.`; },
    count: 'SELECT count(*) AS n FROM site_contacts',
    parts: [['site_contacts', 'DELETE FROM site_contacts']],
  },
  // Last, and on its own, because it is the one that costs you a re-import.
  sites: {
    label: 'The whole provider list',
    get detail() { return `Every site, ${W().contact} and zone, and the import history. `
      + 'You will have to import your spreadsheet again.'; },
    danger: true,
    count: `SELECT (SELECT count(*) FROM sites) + (SELECT count(*) FROM providers) AS n`,
    parts: [
      ['route_pings', 'DELETE FROM route_pings'],
      ['visits', 'DELETE FROM visits'],
      ['calls', 'DELETE FROM calls'],
      ['referrals', 'DELETE FROM referrals'],
      ['site_contacts', 'DELETE FROM site_contacts'],
      ['plan_stops', 'DELETE FROM plan_stops'],
      ['plan_acks', 'DELETE FROM plan_acks'],
      ['day_plans', 'DELETE FROM day_plans'],
      ['rep_positions', 'DELETE FROM rep_positions'],
      // Decisions taken about leads go with the practices they were about,
      // and so does who was told to chase them. Without this last one,
      // clearing everything failed on a foreign key the moment anybody had
      // used the dashboard's assign button — which nothing exercised until
      // there was a test for it.
      ['lead_actions', 'DELETE FROM lead_actions'],
      ['followup_owners', 'DELETE FROM followup_owners'],
      ['provider_therapies', 'DELETE FROM provider_therapies'],
      ['providers', 'DELETE FROM providers'],
      ['messages', 'DELETE FROM messages'],
      ['message_reads', 'DELETE FROM message_reads'],
      ['conversations', "DELETE FROM conversations WHERE kind <> 'room'"],
      ['conversations', 'UPDATE conversations SET last_message_at = NULL'],
      ['sites', 'DELETE FROM sites'],
      ['zones', 'DELETE FROM zones'],
      ['import_batches', 'DELETE FROM import_batches'],
    ],
  },
};

// What is actually in there, so the confirmation names real numbers rather
// than asking someone to delete an unknown quantity.
router.get('/reset/preview', requireAuth, requirePermission('data:reset'), wrap(async (req, res) => {
  const out = [];
  for (const [key, g] of Object.entries(GROUPS)) {
    const row = await db.one(g.count);
    out.push({
      key, label: g.label, detail: g.detail, danger: !!g.danger, rows: Number(row.n) || 0,
    });
  }
  res.json({ confirm: CONFIRM, groups: out, kept: ['users', 'settings', `${W().product} weights`] });
}));

router.post('/reset', requireAuth, requirePermission('data:reset'), wrap(async (req, res) => {
  const body = req.body || {};
  const keys = Array.isArray(body.groups) ? body.groups : [];
  const unknown = keys.filter((k) => !GROUPS[k]);

  if (unknown.length) {
    return res.status(400).json({ error: `Nothing called "${unknown[0]}" can be cleared.` });
  }
  if (!keys.length) {
    return res.status(400).json({ error: 'Pick at least one thing to clear.' });
  }
  if (String(body.confirm || '').trim() !== CONFIRM) {
    return res.status(400).json({ error: `Type ${CONFIRM} to confirm. This cannot be undone.` });
  }

  const cleared = await db.tx(async (client) => {
    const counts = {};
    // The sites group subsumes the others, so run it last and let its own
    // ordered deletes do the work rather than running a table twice.
    const ordered = keys.slice().sort((a, b) => (a === 'sites' ? 1 : b === 'sites' ? -1 : 0));
    for (const key of ordered) {
      for (const [table, sql] of GROUPS[key].parts) {
        const r = await client.query(sql);
        counts[table] = (counts[table] || 0) + r.rowCount;
      }
    }
    return counts;
  });

  // Who wiped what, in the server log, because this is the one action in the
  // app with no undo and no trail of its own.
  console.warn(`DATA RESET by ${req.user.email} (${req.user.role}): ` +
    `${keys.join(', ')} — ${JSON.stringify(cleared)}`);

  res.json({ ok: true, groups: keys, cleared });
}));

module.exports = router;
module.exports.GROUPS = GROUPS;
module.exports.CONFIRM = CONFIRM;
