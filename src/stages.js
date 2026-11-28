// How far a practice has got with us, and what moves it.
//
// Pure functions over plain objects: no database and no clock, so the caller
// passes today. Same promise as visitrules.js and callqueue.js, and for the
// same reason — but there is a second reason here, which is the whole point
// of the file.
//
// The debrief has to tell a rep what their answers are about to do to the
// practice, *before* they press Save, because the form asks "why didn't it
// move?" and that question is dishonest if the app will not say whether it
// moved. So the rule has to run in the browser. It also has to run on the
// server, which is the only place allowed to decide anything. Two copies of
// a rule like that drift, and the way it shows is the worst way: the form
// promising a move the server then does not make. src/debriefform.js exists
// because of exactly this problem on exactly this screen; this file is the
// same answer applied to the stage.
//
// What this file does NOT do: decide points, touch the route score, or know
// what a practice is called. It says which of six positions a practice has
// earned and what would earn the next one.
//
// Stage is not tier, not the opportunity score, and not `lead`. Those three
// are about the present — how big, how worth going after, is there a reason
// to go this week. This is the only one about the relationship over time, and
// it deliberately does not feed any of them yet. Wiring it into scoring would
// reorder every route the day it shipped and make a stage bug and a routing
// bug indistinguishable.

// ------------------------------------------------------------- the stages ---

const UNKNOWN = 0;
const CONTACT_NAMED = 1;
const QUALIFIED = 2;
const ENGAGED = 3;
const FIRST_REFERRAL = 4;
const REPEAT_REFERRER = 5;

// The account's word for a referral, so a stage reads "First order" for a
// business that takes orders. Set from window.RB_ACCOUNT in the browser and
// by src/account.js on the server; defaults to the plain words.
let WORDS = {
  referral: 'referral', referrals: 'referrals', Referral: 'Referral', a_referral: 'a referral',
};
function setWords(w) {
  if (w && typeof w === 'object') WORDS = Object.assign({}, WORDS, w);
}
/* eslint-disable no-undef */
if (typeof window !== 'undefined' && window.RB_ACCOUNT) setWords(window.RB_ACCOUNT.words);
/* eslint-enable no-undef */

const STAGES = [
  {
    n: UNKNOWN,
    key: 'unknown',
    label: 'Unknown',
    short: 'Unknown',
    blurb: 'Nothing established yet.',
  },
  {
    n: CONTACT_NAMED,
    key: 'contact_named',
    label: 'Contact named',
    short: 'Named',
    blurb: 'Somebody who is not the front desk, by name.',
  },
  {
    n: QUALIFIED,
    key: 'qualified',
    label: 'Qualified',
    short: 'Qualified',
    blurb: 'The four questions are answered.',
  },
  {
    n: ENGAGED,
    key: 'engaged',
    label: 'Engaged',
    short: 'Engaged',
    blurb: 'A booked meeting or a lunch actually happened.',
  },
  {
    n: FIRST_REFERRAL,
    key: 'first_referral',
    get label() { return `First ${WORDS.referral}`; },
    short: 'Referred',
    blurb: 'They have sent us at least one.',
  },
  {
    n: REPEAT_REFERRER,
    key: 'repeat_referrer',
    get label() { return `Repeat ${WORDS.referral}s`; },
    short: 'Repeat',
    blurb: 'Two or more in the last six months.',
  },
];

const MAX_STAGE = REPEAT_REFERRER;

const byN = (n) => STAGES[clampStage(n)];
const label = (n) => byN(n).label;
const shortLabel = (n) => byN(n).short;

function clampStage(n) {
  const v = Math.trunc(Number(n));
  if (!Number.isFinite(v) || v < UNKNOWN) return UNKNOWN;
  return v > MAX_STAGE ? MAX_STAGE : v;
}

// ----------------------------------------------------------- the constants ---

// Two or more in six months is a repeat referrer. A practice that sent one in
// March and one in October is not in a habit, it has sent two.
const REPEAT_WINDOW_DAYS = 180;
const REPEAT_MIN = 2;

// Was referring, then stopped. The points add-on already treats 90 days of
// nothing as dormant and pays a `site_reactivated` award when it breaks; this
// is the same fact, so it is the same number, defined here once. The add-on
// reads it from this file rather than keeping its own copy — core must not
// depend on an add-on that can be removed, but the add-on may depend on core.
const LAPSED_DAYS = 90;

// Stalled.
//
// Asked for as "3 visits or 45 days at the same stage". The visits half is
// kept as it was. The days half is not a flat number here, because the flat
// number does not survive contact with the cadence column: tier A is on a
// 14-day cadence, tier B 30, tier C 90. At 45 days flat, every one of the
// tier C practices is flagged stalled a month and a half before anybody was
// ever going to visit it again — a stall list that fires on practices nobody
// was neglecting is a list that stops being read.
//
// So: two of the practice's own cadences. On tier A that is 28 days and
// stricter than 45; on tier C it is 180 and honest.
const STALL_VISITS = 3;
const STALL_CADENCES = 2;

// A practice with no visits is not stalled, it is not started. Without this,
// the feature's first act is to flag almost every practice on the list.
const STALL_MIN_VISITS = 1;

// ------------------------------------------------------------------ helpers ---

function dayOf(d) {
  if (!d) return null;
  const t = d instanceof Date ? d : new Date(d);
  return Number.isNaN(t.getTime()) ? null : t;
}

function daysBetween(from, to) {
  const a = dayOf(from);
  const b = dayOf(to);
  if (!a || !b) return null;
  return Math.floor((b.getTime() - a.getTime()) / 86400000);
}

// Who counts as a named contact. The front desk is not one: the whole point
// of the stage is that somebody with a say in where referrals go has a name
// attached to them. 'nobody' is the closed door.
const NAMED_ROLES = ['prescriber', 'coordinator', 'office_manager'];

const isNamed = (who, name) =>
  NAMED_ROLES.includes(String(who || '')) && !!String(name || '').trim();

// A meeting that happened, as opposed to one in a diary.
const HELD_MEETING = ['booked_meeting', 'lunch'];

const isHeldMeeting = (visitType) => HELD_MEETING.includes(String(visitType || ''));

/**
 * Are the four questions answered?
 *
 * Question three is a confirmation rather than an answer — we already bought
 * who they send to, so the rep confirms or corrects what the screen shows —
 * which is why it tests `qual_sends_to` and not a free-text field. A 'wrong'
 * answer still counts as answered: they told us it was wrong and what it
 * really is, which is more information than 'right', not less.
 *
 * Chair wait and forced-out payers are free text because a rep is repeating
 * what they were told. Blank means unanswered; anything typed means answered.
 */
function isQualified(site = {}) {
  const has = (v) => !!String(v == null ? '' : v).trim();
  return !!site.qual_in_house
    && has(site.qual_chair_wait)
    && !!site.qual_sends_to
    && has(site.qual_forced_out);
}

/** Which of the four are still missing, in the order the form asks them. */
function missingQuestions(site = {}) {
  const has = (v) => !!String(v == null ? '' : v).trim();
  const out = [];
  if (!site.qual_in_house) out.push('whether they do it in-house');
  if (!has(site.qual_chair_wait)) out.push('how far out they are booked');
  if (!site.qual_sends_to) out.push('who they send to now');
  if (!has(site.qual_forced_out)) out.push('what forces them to send it out');
  return out;
}

// ------------------------------------------------------------- the machine ---

/**
 * The highest stage the evidence supports.
 *
 * Everything this needs is counted by the caller and handed over as plain
 * numbers and booleans, so this function cannot accidentally ask the database
 * a different question than the backfill did.
 *
 * facts:
 *   has_named_contact   bool   a debrief or call recorded a named non-desk person
 *   qualified           bool   isQualified(site)
 *   has_held_meeting    bool   a completed visit of type booked_meeting or lunch
 *   referrals_total     number every referral ever logged against the practice
 *   referrals_in_window number referrals in the last REPEAT_WINDOW_DAYS
 *
 * Any referral counts, whatever became of it. A declined or lost referral is
 * still a practice that sent us a patient, which is the thing the stage is
 * about; whether we kept the business is what referrals.status is for.
 * Decided 24 Nov.
 */
function earnedStage(facts = {}) {
  const referrals = Number(facts.referrals_total || 0);
  const recent = Number(facts.referrals_in_window || 0);

  if (referrals >= REPEAT_MIN && recent >= REPEAT_MIN) return REPEAT_REFERRER;
  if (referrals >= 1) return FIRST_REFERRAL;
  if (facts.has_held_meeting) return ENGAGED;
  if (facts.qualified) return QUALIFIED;
  if (facts.has_named_contact) return CONTACT_NAMED;
  return UNKNOWN;
}

/**
 * What the stage becomes, given where it is and what the evidence now says.
 *
 * Upward only. A practice that reached engaged and then had a bad visit does
 * not slide back to qualified — the meeting still happened, and a stage that
 * went down on its own would make the history unreadable. Only a manager can
 * lower one, through setByHand.
 *
 * Returns null when nothing changes, so the caller writes no event row.
 */
function nextStage(current, facts = {}) {
  const from = clampStage(current);
  const earned = earnedStage(facts);
  return earned > from ? earned : null;
}

/**
 * What a manager's override does. Separate from nextStage because this is the
 * one path allowed to go down, and the one that insists on a reason.
 */
function setByHand(current, to, reason) {
  const from = clampStage(current);
  const next = clampStage(to);
  const why = String(reason == null ? '' : reason).trim();
  if (!why) return { ok: false, error: 'A reason is required to set the stage by hand.' };
  if (next === from) return { ok: false, error: `Already at ${label(from)}.` };
  return { ok: true, from, to: next, reason: why };
}

// ------------------------------------------------- what the debrief will do ---

/**
 * What this debrief, as filled in so far, will do to the practice.
 *
 * This is the function the browser calls on every tap and the server calls on
 * save, and the reason the file is pure. It answers three things the form
 * needs at once: whether the stage moves, what to say about it, and therefore
 * whether to insist on a reason.
 *
 * draft is what is on the form right now: { met_who, met_name, visit_type,
 * booked_kind, next_step_on }. site is the practice as it stands.
 *
 * Returns { from, to, moved, requireReason, line, next }.
 *   moved          the stage will go up when this is saved
 *   requireReason  ask "why didn't it move?" — i.e. it will not move, and the
 *                  practice is somewhere a visit could in principle move it
 *   line           one sentence for the form, in the rep's terms
 */
function debriefEffect(draft = {}, site = {}, facts = {}) {
  const from = clampStage(site.stage);

  // A visit can only establish the first three. Stages 4 and 5 come from
  // intake logging a referral, and nothing a rep writes in a car park should
  // be able to claim one.
  const now = {
    has_named_contact: facts.has_named_contact || isNamed(draft.met_who, draft.met_name),
    qualified: facts.qualified || isQualified(site),
    has_held_meeting: facts.has_held_meeting || isHeldMeeting(draft.visit_type),
    referrals_total: Number(facts.referrals_total || 0),
    referrals_in_window: Number(facts.referrals_in_window || 0),
  };

  const to = nextStage(from, now);
  const moved = to != null;

  // Not asked where the question has no answer. A practice already at the top
  // of what a visit can reach has nothing for the rep to explain, and nor
  // does one on hold — somebody has already decided why it is not moving.
  const reachable = from < ENGAGED;
  const onHold = !!site.stage_hold;
  const requireReason = !moved && reachable && !onHold;

  let line;
  if (moved) {
    line = `Moves to ${label(to)}.`;
  } else if (onHold) {
    line = `On hold — ${holdLabel(site.stage_hold)}. Stage stays at ${label(from)}.`;
  } else if (!reachable) {
    line = `Stays at ${label(from)}. Only ${WORDS.a_referral} moves it on from here.`;
  } else {
    line = `Stays at ${label(from)}. ${whatWouldMove(from, site, draft)}`;
  }

  return { from, to, moved, requireReason, line, next: moved ? to : from + 1 };
}

/** The sentence after "Stays at X." — what the rep would have to do instead. */
function whatWouldMove(from, site = {}, draft = {}) {
  if (from < CONTACT_NAMED) {
    return 'Getting a name and a role for somebody past the front desk moves them to Contact named.';
  }
  if (from < QUALIFIED) {
    const missing = missingQuestions(site);
    if (!missing.length) return 'Answering the four questions moves them to Qualified.';
    return `Answering ${listOf(missing)} moves them to Qualified.`;
  }
  // from === QUALIFIED
  const when = draft.next_step_on ? ` ${plainDate(draft.next_step_on)}` : '';
  const what = draft.booked_kind === 'lunch' ? 'lunch'
    : draft.booked_kind === 'in_service' ? 'in-service'
      : draft.booked_kind === 'meeting' ? 'meeting'
        : null;
  return what
    ? `Holding the${when} ${what} moves them to Engaged.`
    : 'Holding a booked meeting or a lunch moves them to Engaged.';
}

// ------------------------------------------------------------------- goals ---

/**
 * The one thing that would move this practice on, in a sentence.
 *
 * Used twice: the "Next" line on the practice page, and the goal on the
 * exec's stop card before they walk in. Same sentence both places on purpose
 * — a rep who read it this morning should see the same words at the door.
 *
 * booked is the soonest thing on the books: { kind, on } or null.
 */
function goal(site = {}, booked = null) {
  const from = clampStage(site.stage);
  if (site.stage_hold) {
    return `On hold — ${holdLabel(site.stage_hold)}.${
      site.stage_hold_reason ? ` ${site.stage_hold_reason}` : ''}`;
  }
  const soon = booked && booked.on
    ? ` ${bookedWord(booked.kind)} booked for ${plainDate(booked.on)}.` : '';

  switch (from) {
    case UNKNOWN:
      return `Get a name and a role for whoever handles ${WORDS.referrals}.${soon}`;
    case CONTACT_NAMED: {
      const missing = missingQuestions(site);
      return missing.length
        ? `Ask ${listOf(missing)}.${soon}`
        : `Answer the four questions.${soon}`;
    }
    case QUALIFIED: {
      const who = site.referral_contact
        ? ` with ${site.referral_contact}` : ' with the decision-maker';
      return `Hold a lunch or meeting${who}.${soon}`;
    }
    case ENGAGED:
      return `Ask for the first ${WORDS.referral}.${soon}`;
    case FIRST_REFERRAL:
      return `Keep it going — two in six months makes them a repeat customer.${soon}`;
    default:
      return `Keep the relationship warm.${soon}`;
  }
}

const BOOKED_WORDS = {
  revisit: 'Follow-up visit',
  lunch: 'Lunch',
  in_service: 'In-service',
  meeting: 'Meeting',
};
const bookedWord = (k) => BOOKED_WORDS[k] || 'Next step';

const HOLD_WORDS = { calls_only: 'calls only', not_a_fit: 'not a fit' };
const holdLabel = (h) => HOLD_WORDS[h] || String(h || '');

// ------------------------------------------------------------------- flags ---

/**
 * Stuck at the same stage.
 *
 * facts: { visits_since_stage, cadence_days }
 *
 * On hold is not stalled: somebody decided, and a flag telling a manager to
 * look at a practice they deliberately parked is noise.
 */
function stalled(site = {}, facts = {}, today = new Date()) {
  if (site.stage_hold) return null;
  const visits = Number(facts.visits_since_stage || 0);
  if (visits < STALL_MIN_VISITS) return null;
  if (clampStage(site.stage) >= MAX_STAGE) return null;

  if (visits >= STALL_VISITS) {
    return { why: 'visits', visits, days: daysBetween(site.stage_since, today) };
  }
  const days = daysBetween(site.stage_since, today);
  const cadence = Math.max(1, Number(facts.cadence_days) || 90);
  if (days != null && days >= cadence * STALL_CADENCES) {
    return { why: 'days', visits, days, cadence };
  }
  return null;
}

/**
 * Was referring, and has stopped.
 *
 * Only means anything at stage 4 or 5: a practice that never referred cannot
 * lapse. Measured from the last referral, not from the stage date, because
 * the stage stops moving once they are a repeat referrer and the whole point
 * is to notice the ones that went quiet.
 */
function lapsed(site = {}, facts = {}, today = new Date()) {
  if (site.stage_hold) return null;
  if (clampStage(site.stage) < FIRST_REFERRAL) return null;
  const days = daysBetween(facts.last_referral_at, today);
  if (days == null || days < LAPSED_DAYS) return null;
  return { days, last: facts.last_referral_at };
}

// -------------------------------------------------------------------- words ---

/** "a, b and c" — used in the goal lines, which are read aloud in a car park. */
function listOf(items) {
  const a = items.filter(Boolean);
  if (!a.length) return '';
  if (a.length === 1) return a[0];
  return `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * "Dec 9". Deliberately not toLocaleDateString: this module is pure and
 * shared with the browser, and the two would disagree about the day whenever
 * the server's timezone and the phone's did.
 */
function plainDate(d) {
  const s = String(d || '').slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return String(d || '');
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}`;
}

const CAUSE_WORDS = {
  debrief: 'from a visit',
  call: 'from a call',
  qualification: 'four questions answered',
  get referral() { return `${WORDS.a_referral} was logged`; },
  manager: 'set by hand',
  backfill: 'from existing data',
};

// This file is served to the browser as well as required here — see the
// route in src/server.js. That is the whole point of it being pure: the
// debrief has to tell a rep what their answers will do before they press
// Save, and the server has to decide the same thing afterwards. One file
// loaded twice cannot drift; two files always do.
//
// Nothing above this line may require() anything, use a timer, or touch a
// clock. If it ever needs to, the thing it needs belongs in
// src/stagestore.js instead.
const API = {
  setWords,
  UNKNOWN,
  CONTACT_NAMED,
  QUALIFIED,
  ENGAGED,
  FIRST_REFERRAL,
  REPEAT_REFERRER,
  MAX_STAGE,
  STAGES,
  CAUSE_WORDS,
  REPEAT_WINDOW_DAYS,
  REPEAT_MIN,
  LAPSED_DAYS,
  STALL_VISITS,
  STALL_CADENCES,
  STALL_MIN_VISITS,
  NAMED_ROLES,

  clampStage,
  label,
  shortLabel,
  byN,
  holdLabel,
  bookedWord,
  plainDate,
  listOf,

  isNamed,
  isHeldMeeting,
  isQualified,
  missingQuestions,

  earnedStage,
  nextStage,
  setByHand,
  debriefEffect,
  goal,
  stalled,
  lapsed,
};

/* eslint-disable no-undef */
if (typeof module !== 'undefined' && module.exports) module.exports = API;
if (typeof window !== 'undefined') window.RBStages = API;
/* eslint-enable no-undef */
