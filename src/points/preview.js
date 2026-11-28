// What a visit is about to earn, worked out before it is saved.
//
// The rep sees this on the Save button in the debrief: "Save · +20 pts · next
// stop". That number has to be the number the ledger writes thirty seconds
// later, and the only way to be sure of that is to run the same rules over
// the same facts rather than keep a second copy of the arithmetic on the
// phone. A copy on the phone was the first version of this, and it was wrong
// in three ways nobody would have noticed until a rep did: it hard-coded 250
// metres when the geofence is a setting, it hard-coded 5/5/10 when the values
// are editable in the rules editor, and it knew nothing about the daily cap
// or the 30-day decision-maker window, so it cheerfully promised points that
// were never going to be paid.
//
// So: no rule logic here. This reads the facts, asks rules.js the same
// questions listeners.js asks it, and then asks the ledger what has already
// been paid. Nothing is written.
//
// The one thing it has to assume is the debrief itself. rules.forVisit
// requires a written-up visit, and at preview time the rep is in the middle
// of writing it up — so the preview answers the question "if you save this
// now, what is it worth", with the write-up taken as given. Every other
// condition is checked for real.

const db = require('../db');
const { words: W } = require('../terms');
const { businessTz } = require('../clock');
const { MET_TO_ROLE } = require('../debriefform');
const rules = require('./rules');
const store = require('./store');

const { dayOf } = rules;

const fence = async () => (await db.getSetting('geofence', { verified_meters: 250 }))
  .verified_meters;

/**
 * Has this person already hit the daily cap on this rule today?
 *
 * The same count store.award() does before it writes, asked read-only. A cap
 * already reached means the award will be refused, and a preview that does
 * not know that is the preview promising points that will not arrive.
 */
async function capReached(userId, rule, day) {
  if (!rule || rule.daily_cap == null) return false;
  const hit = await db.one(
    `SELECT count(*)::int AS n FROM pts_ledger
      WHERE user_id = $1 AND rule_key = $2 AND occurred_on = $3
        AND reverses_id IS NULL
        AND id NOT IN (SELECT reverses_id FROM pts_ledger
                        WHERE reverses_id IS NOT NULL AND user_id = $1)`,
    [userId, rule.rule_key, day],
  );
  return !!(hit && hit.n >= rule.daily_cap);
}

/**
 * Getting past the desk is paid once per practice per 30 days. Same query
 * listeners.js runs before it awards, so the preview and the award agree on
 * what "already had this one" means.
 */
async function deskAlreadyPaid(siteId, day) {
  const recent = await db.one(
    `SELECT 1 FROM pts_ledger l
       JOIN visits v ON v.id = l.source_id AND l.source_type = 'visit'
      WHERE l.rule_key = 'decision_maker_met' AND v.site_id = $1
        AND l.occurred_on > $2::date - 30 AND l.points > 0
      LIMIT 1`,
    [siteId, day],
  );
  return !!recent;
}

/**
 * The preview for one visit and one answer to "who did you get in front of".
 *
 * Returns { verified, why, total, bits } where bits carry the rule's own
 * label and its current value, so the screen never names a rule or a number
 * of its own.
 */
async function forVisit(visitId, metWho, opts = {}) {
  const v = await db.one(
    `SELECT v.id, v.user_id, v.site_id, v.status, v.meters_from_site,
            v.duration_seconds, v.started_at, v.ended_at, s.tier
       FROM visits v JOIN sites s ON s.id = v.site_id
      WHERE v.id = $1`,
    [visitId],
  );
  if (!v) return null;

  // An in-progress visit has no duration yet — it is however long the rep has
  // been standing there. A finished one has its own.
  const seconds = v.duration_seconds != null
    ? Number(v.duration_seconds)
    : Math.max(0, Math.round((Date.now() - new Date(v.started_at).getTime()) / 1000));

  const day = dayOf(v.ended_at || Date.now(), businessTz());
  const all = await store.rules({ fresh: true });

  const verdict = rules.forVisit({
    duration_seconds: seconds,
    meters_from_site: v.meters_from_site,
    // Taken as given: the rep is filling it in as they read this.
    debrief: { previewing: true },
    fence_meters: await fence(),
    tier: v.tier,
  });

  const bits = [];
  const skipped = [];
  const add = async (key, rule) => {
    if (!rule || !rule.active) return;
    if (await capReached(v.user_id, rule, day)) {
      skipped.push(`${rule.label || key} — daily cap of ${rule.daily_cap} already reached`);
      return;
    }
    bits.push({ rule_key: key, label: rule.label || key, points: Number(rule.points) || 0 });
  };

  for (const a of verdict.awards) await add(a.rule_key, all[a.rule_key]);

  if (verdict.verified) {
    const met = rules.metDecisionMaker({
      met_who: metWho || null,
      contact_role: MET_TO_ROLE[metWho] || null,
    });
    if (met.awards.length) {
      if (await deskAlreadyPaid(v.site_id, day)) {
        skipped.push(`Decision-maker met — already paid at this ${W().office} in the last 30 days`);
      } else {
        await add('decision_maker_met', all.decision_maker_met);
      }
    }
  }

  return {
    visit_id: v.id,
    met_who: metWho || null,
    verified: verdict.verified,
    why: verdict.why,
    // Not previewed here: the route-adherence award, which is settled when
    // the day closes rather than at a stop, and the appointment and referral
    // awards, which are somebody else's action on another day. The rep's own
    // card shows those; a button in a car park should only promise what
    // pressing it earns.
    total: bits.reduce((n, b) => n + b.points, 0),
    bits,
    skipped,
    ...(opts.extra || {}),
  };
}

/**
 * Who a referral logged now would credit, before it is logged.
 *
 * The same question onReferral answers a moment later, asked while the
 * intake desk is still typing — because that is the one moment where
 * somebody can still say "that is not right, the visit was the week
 * before" with the paper in front of them.
 *
 * Core answers what came before, as a sequence, and stops there: see the
 * note at the top of src/attribution.js for why it will not call that
 * credit. This answers the other half, on the basis set out in REMOVAL.md.
 */
async function forReferral(siteId, date) {
  const attribution = require('../attribution');
  const listeners = require('./listeners');

  const touch = await attribution.lastTouch(siteId, date);
  const credit = await listeners.creditFor({ touch: touch || null });
  if (!credit.user_id) {
    return { credits: null, why: credit.why, window_days: attribution.WINDOW_DAYS };
  }
  const who = await db.one('SELECT name FROM users WHERE id = $1', [credit.user_id]);
  const all = await store.rules({ fresh: true });

  // Only the rule that always fires. Whether this is the practice's first
  // ever, or its first in ninety days, depends on referrals that may not be
  // in yet and on the date somebody is still typing — a preview that
  // promised a hundred points and paid fifty would be worse than silence.
  const r = all.referral_received;
  return {
    credits: {
      user_id: credit.user_id,
      name: who ? who.name : null,
      days_after: credit.days_after,
      label: r && r.active ? (r.label || `${W().Referral} credited`) : null,
      points: r && r.active ? Number(r.points) || 0 : 0,
    },
    why: null,
    window_days: attribution.WINDOW_DAYS,
  };
}

module.exports = { forVisit, forReferral };
