// What each thing is worth, decided from facts alone.
//
// Everything in this file is pure: facts in, a list of awards out. No
// database, no clock, no environment. That is what makes the rules testable
// one at a time, and it is the same discipline src/callqueue.js and
// src/visitrules.js are held to in core.
//
// An "award" is { rule_key, points, note } and nothing else. Whether it can
// actually be written — the daily cap, whether it has been awarded already —
// is the ledger's business, not a rule's, because both of those are questions
// about history and this file does not get to see history.

const zone = require('../zone');
const { words: W } = require('../terms');

// A business date is the date where the pharmacy is, not where the server is.
// A visit finished at 7pm Eastern belongs to that day; a server on UTC filed
// it under tomorrow, which is the bug the date fix in the fix list is about.
// en-CA formats as YYYY-MM-DD, which is what a DATE column wants.
function dayOf(when, tz) {
  const d = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(d.getTime())) return null;
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(d);
  } catch (e) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zone.get(), year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(d);
  }
}

// Whole days between two business dates. Both are YYYY-MM-DD, so this is
// calendar arithmetic and not a duration: a visit at 11pm and a referral at
// 1am the next morning are one day apart, which is what somebody counting
// days would say.
function daysBetween(from, to) {
  if (!from || !to) return null;
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86400000);
}

// The shortest encounter that counts as a visit. Below this somebody walked
// in, left a brochure at the desk and walked out, which is worth doing and is
// not what the points are for.
const MIN_SECONDS = 10 * 60;

// Roles that mean the rep got past the front desk. Matched loosely because
// this is free text a rep types on a phone, and "referral co-ordinator",
// "Referral Coordinator" and "office mgr / referrals" are all the same
// person. Deliberately does NOT match a bare "receptionist" or "front desk".
const DECISION_MAKER = /coordinator|co-ordinator|referral|office manager|practice manager|\bmd\b|\bdo\b|\bnp\b|\bpa\b|physician|doctor|provider|owner|director|administrator/i;

const isDecisionMaker = (role) => !!role && DECISION_MAKER.test(String(role));

/**
 * A completed visit.
 *
 * facts: { duration_seconds, meters_from_site, debrief, fence_meters,
 *          tier, contact_role, outcome }
 *
 * Verification is all three of: the GPS put them at the address, they were
 * inside long enough, and they wrote it up. Any one missing and the visit
 * scores nothing — not a reduced score, nothing. The whole reason this rule
 * exists is that a number you can earn without going somewhere is not a
 * measure of going somewhere.
 *
 * A visit with no GPS fix at all is unverified. That is harsh on a rep in a
 * basement, and it is the only answer that cannot be gamed by turning
 * location services off.
 */
function forVisit(facts = {}) {
  const out = [];
  const fence = Number(facts.fence_meters);
  // Number(null) is 0 and Number('') is 0, so a visit with no GPS reading at
  // all came out as nought metres from the door — perfectly verified, and the
  // easiest possible way to earn the points: turn location services off. The
  // null check has to come before the arithmetic, not inside it.
  // Everything empty has to be turned into NaN before any comparison runs.
  // Number(null), Number('') and Number('   ') are all 0, so each of them
  // read as nought metres from the door — perfectly verified. Checking
  // against '' alone was not enough: a whitespace string walked through it.
  const raw = facts.meters_from_site;
  const metres = (raw === null || raw === undefined || String(raw).trim() === '')
    ? NaN : Number(raw);
  const hasFix = Number.isFinite(metres);
  const atAddress = hasFix && Number.isFinite(fence) && metres <= fence;
  const longEnough = Number(facts.duration_seconds || 0) >= MIN_SECONDS;
  const writtenUp = !!facts.debrief
    && typeof facts.debrief === 'object'
    && Object.keys(facts.debrief).length > 0;

  if (!(atAddress && longEnough && writtenUp)) {
    return { awards: [], verified: false, why: [
      // eslint-disable-next-line no-nested-ternary
      atAddress ? null : (hasFix ? 'arrival outside the geofence' : 'no GPS fix on arrival'),
      longEnough ? null : 'under ten minutes inside',
      writtenUp ? null : 'no debrief',
    ].filter(Boolean) };
  }

  out.push({ rule_key: 'visit_verified', points: null, note: null });
  if (String(facts.tier || '').toUpperCase() === 'A') {
    out.push({ rule_key: 'visit_a_tier', points: null, note: `tier ${W().A_office}` });
  }
  return { awards: out, verified: true, why: [] };
}

// The two answers to "who did you get in front of" that count as getting
// past the desk. The 2.0 form asks it as four buttons, and where a rep
// tapped one of these two the answer is settled — no pattern matching, no
// argument about whether "office manager" is a decision-maker.
//
// The office manager and the front desk do not count. That is the 2.0 spec's
// own line: "the prescriber and referral coordinator answers both count as
// meeting the decision-maker." It is a narrower answer than DECISION_MAKER
// below gives, and it is the one that applies wherever the structured answer
// exists.
const DECISION_MAKER_ANSWERS = new Set(['prescriber', 'coordinator']);

/**
 * Did this visit get to somebody who decides.
 *
 * Separate from forVisit because it has a per-practice cooldown rather than a
 * daily cap, and because it can also be earned from a contact saved later
 * from the same conversation.
 *
 * Two eras of answer, and the structured one wins where it exists. 2.0 sends
 * met_who, which is one of four buttons; the old form sent whatever the rep
 * typed into "who did you speak with", which is why DECISION_MAKER is a
 * pattern at all. Reading the pattern first would mean the word a rep typed
 * two years ago overruling the button they tapped this morning — and it
 * would answer the office-manager question by accident, in a regex, rather
 * than where it was decided.
 */
function metDecisionMaker(facts = {}) {
  if (facts.met_who) {
    if (!DECISION_MAKER_ANSWERS.has(String(facts.met_who))) return { awards: [] };
    return {
      awards: [{
        rule_key: 'decision_maker_met',
        points: null,
        note: String(facts.contact_role || facts.met_who).slice(0, 80),
      }],
    };
  }
  const role = facts.contact_role
    || (facts.debrief && facts.debrief.spoke_with_role)
    || null;
  if (!isDecisionMaker(role)) return { awards: [] };
  return {
    awards: [{
      rule_key: 'decision_maker_met',
      points: null,
      note: String(role).slice(0, 80),
    }],
  };
}

/**
 * A contact worth having.
 *
 * A name on its own is a note somebody wrote down. A name with a role and a
 * way to reach them is a contact the next person can use, and that is the
 * difference being paid for.
 */
function forContact(facts = {}) {
  const filled = new Set(facts.filled || []);
  const useful = filled.has('role') && (filled.has('phone') || filled.has('email'));
  if (!useful) return { awards: [] };
  return { awards: [{ rule_key: 'contact_profile', points: null, note: null }] };
}

/**
 * The day's route, once every stop on it has been settled.
 *
 * Completed stops only. The spec this came from counted a stop skipped with a
 * reason as adherence, which in this app means every finished day scores
 * 100%: the API refuses a skip that does not give a reason, so there is no
 * such thing as an unexplained skip to fall short on.
 *
 * The cost of the stricter rule is that a rep who finds a practice shut loses
 * the day's adherence through no fault of their own. That is a real unfairness
 * and it is the lesser one — the alternative pays fifteen points for a day of
 * eight reasoned skips.
 */
const ADHERENCE = 0.9;

function forPlan(facts = {}) {
  const stops = Number(facts.stops || 0);
  const done = Number(facts.done || 0);
  if (stops <= 0) return { awards: [], rate: null };
  const rate = done / stops;
  if (rate < ADHERENCE) return { awards: [], rate };
  return {
    awards: [{
      rule_key: 'route_adherence',
      points: null,
      note: `${done} of ${stops} stops`,
    }],
    rate,
  };
}

/**
 * An appointment booked by a caller.
 */
function forAppointment(facts = {}) {
  if (!facts.appointment_at) return { awards: [] };
  return {
    awards: [{
      rule_key: 'lunch_booked',
      points: null,
      note: facts.kind || null,
    }],
  };
}

/**
 * A referral that has been credited to somebody.
 *
 * The attribution itself happens before this is called — src/attribution.js
 * owns the window and this file is not allowed a second opinion about it.
 * What this decides is which rules that credit triggers.
 *
 * facts: { first_ever, dormant_days, days_after }
 */
const DORMANT_DAYS = 90;

function forReferral(facts = {}) {
  const out = [{ rule_key: 'referral_received', points: null, note: null }];
  if (facts.first_ever) {
    out.push({
      rule_key: 'first_referral_site',
      points: null,
      note: `first ${W().referral} this ${W().office} has ever sent`,
    });
  } else if (Number(facts.dormant_days) >= DORMANT_DAYS) {
    out.push({
      rule_key: 'site_reactivated',
      points: null,
      note: `nothing for ${Math.round(facts.dormant_days)} days before this`,
    });
  }
  return { awards: out };
}

module.exports = {
  dayOf, daysBetween, isDecisionMaker,
  forVisit, metDecisionMaker, forContact, forPlan, forAppointment, forReferral,
  MIN_SECONDS, ADHERENCE, DORMANT_DAYS, DECISION_MAKER, DECISION_MAKER_ANSWERS,
};
