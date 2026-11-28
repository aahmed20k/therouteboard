// Where a referral can go from where it is.
//
// A status that can be set to anything is not a status, it is a free-text
// field with extra steps. "Started" has to be the end of a path that went
// through "accepted", or the word stops carrying the one meaning anybody
// cares about: a patient is on service.
//
// So the moves are written out rather than left to whoever is holding the
// keyboard. Three of the six states are endings — once a referral has
// started, been declined, or been lost, that is the last thing it did. The
// only state a referral can climb back out of is missing_info, because
// waiting on a signature is not a verdict.
//
// Pure: no database, no clock, no request. The route does the reading and
// writing; this decides what is allowed.

const { words: W } = require('./terms');

// Every state a referral can be in. The first four predate this file and are
// unchanged; missing_info and lost were added because they describe places
// referrals really sit and nothing else did.
const STATUSES = [
  'received',      // logged, nothing done with it yet
  'missing_info',  // waiting on the practice for something
  'accepted',      // we have what we need and are taking it
  'started',       // patient on service — the ending worth having
  'declined',      // we or the payer said no
  'lost',          // went somewhere else, or went quiet
];

// from -> where it may go next. An empty list is an ending.
const MOVES = {
  received: ['accepted', 'missing_info', 'declined', 'lost'],
  missing_info: ['received', 'accepted', 'declined', 'lost'],
  accepted: ['started', 'declined', 'lost'],
  started: [],
  declined: [],
  lost: [],
};

const FINAL = Object.keys(MOVES).filter((s) => !MOVES[s].length);

// An ending has to say why. "Lost" on its own tells whoever reads it back in
// three months precisely nothing, and the reason is the only part of a lost
// referral anybody can act on.
const NEEDS_REASON = new Set(['declined', 'lost']);

// And a referral waiting on somebody else needs a date to chase it by, or it
// waits for ever and nobody notices.
const NEEDS_CHASE_BY = new Set(['missing_info']);

// The two endings worth telling the person whose visit or call came before it.
// Not the steps in between: "accepted" is bookkeeping, and a notification for
// every step is how a bell becomes something people switch off.
const WORTH_TELLING = new Set(['started', 'declined']);

const isStatus = (s) => STATUSES.includes(String(s));
const hasText = (v) => typeof v === 'string' && v.trim().length > 0;
const isDay = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim())
  && !Number.isNaN(Date.parse(`${v.trim()}T12:00:00Z`));

/**
 * May this referral move, and does it carry what the new state requires?
 *
 * @param {object} a
 * @param {string} a.from         the status it is in now
 * @param {string} a.to           where it is being asked to go
 * @param {string} [a.reason]     status_reason
 * @param {string} [a.chaseBy]    chase_by, YYYY-MM-DD
 * @returns {{ok: true}|{ok: false, error: string}}
 */
function check({ from, to, reason, chaseBy }) {
  if (!isStatus(to)) {
    return { ok: false, error: `Status must be one of: ${STATUSES.join(', ')}.` };
  }
  const allowed = MOVES[from];
  if (!allowed) {
    // A row holding something the app has never heard of. Say so rather than
    // letting it move anywhere, which is the one way a bad value spreads.
    return { ok: false, error: `This ${W().referral} is in an unknown state (${from}).` };
  }
  if (!allowed.includes(to)) {
    return {
      ok: false,
      error: allowed.length
        ? `${W().A_referral} in "${from}" can only go to: ${allowed.join(', ')}.`
        : `${W().A_referral} in "${from}" has finished — it cannot be moved again.`,
    };
  }
  if (NEEDS_REASON.has(to) && !hasText(reason)) {
    return { ok: false, error: `Say why it was ${to}: a reason is required.` };
  }
  if (NEEDS_CHASE_BY.has(to)) {
    if (!hasText(chaseBy)) {
      return { ok: false, error: 'Give a date to chase it by.' };
    }
    if (!isDay(chaseBy)) {
      return { ok: false, error: 'The chase-by date must be a real date, as YYYY-MM-DD.' };
    }
  }
  return { ok: true };
}

/** How each state reads on screen. */
const LABEL = {
  received: 'Received',
  missing_info: 'Waiting on them',
  accepted: 'Accepted',
  started: 'On service',
  declined: 'Declined',
  lost: 'Lost',
};

module.exports = {
  STATUSES, MOVES, FINAL, NEEDS_REASON, NEEDS_CHASE_BY, WORTH_TELLING, LABEL,
  check, isStatus,
};
