// Where the practice stands, asked at the end of every visit.
//
// The debrief recorded how the visit felt: how it went, what they asked, what
// the rep was unprepared for. All of that is for the rep and the talk track,
// and all of it is prose. None of it answered the only question the rest of
// the app can act on — did this practice say anything that changes what
// happens next.
//
// Four answers, because four is what a rep will actually read in a parking lot,
// and each one does exactly one thing:
//
//   has_patient  somebody is about to send a referral. The practice becomes a
//                lead and intake is told to watch for it. No revisit date is
//                invented: a referral is coming, and a date three weeks out
//                would sit on the practice looking like a plan.
//   interested   nothing today, but the door is open. Come back in three
//                weeks — the default from the spec.
//   not_now      come back in three months. Deliberately not "dead": a
//                receptionist having a bad morning is not a practice writing
//                us off, and marking it dead takes it out of the ranking.
//   no_access    never got in front of anybody. The cadence already handles
//                this, so no date is set. The one thing worth keeping is a
//                name, if they got one, whether or not the rep remembered to
//                tick the save box — it is the only thing that visit produced.
//
// Pure: no database and no clock. The caller passes today.

const { words: W } = require('./terms');

const STANCES = {
  has_patient: {
    label: 'They have a patient for us',
    hint: 'Somebody said they have someone to send. Intake will watch for it.',
  },
  interested: {
    label: 'Interested, nothing to send today',
    hint: 'Worth coming back in about three weeks.',
  },
  not_now: {
    label: 'Not right now',
    hint: 'Back in about three months. Not a no forever.',
  },
  no_access: {
    label: 'Never got in front of anyone',
    hint: 'Blocked at the desk, or the person was out.',
  },
};

// Days until the next visit, where the answer implies one. has_patient and
// no_access deliberately set nothing.
const COME_BACK_IN = { interested: 21, not_now: 90 };

const valid = (s) => Object.prototype.hasOwnProperty.call(STANCES, s);

/** YYYY-MM-DD, n days on. Null for anything that is not a date. */
function addDays(day, n) {
  const s = String(day == null ? '' : day).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.parse(`${s}T12:00:00Z`);
  if (!Number.isFinite(t)) return null;
  return new Date(t + n * 86400000).toISOString().slice(0, 10);
}

/**
 * What the app does about an answer.
 *
 * @param stance one of STANCES
 * @param opts   { today, due, contact_name } — `due` is the date the rep
 *               typed into "come back on", if any
 * @returns {{due:string|null, lead:string|null, tell_intake:boolean,
 *            keep_contact:boolean}} due is only ever a date to fill in where
 *            the rep left it empty; null means leave it alone.
 */
function effectsOf(stance, opts = {}) {
  const o = opts || {};
  const out = { due: null, lead: null, tell_intake: false, keep_contact: false };
  if (!valid(stance)) return out;

  if (stance === 'has_patient') {
    out.lead = 'lead';
    out.tell_intake = true;
    return out;
  }
  // The rep standing in the office knows better than the default, so a date
  // they set is never overwritten.
  const days = COME_BACK_IN[stance];
  if (days && !o.due) out.due = addDays(o.today, days);
  if (stance === 'no_access' && String(o.contact_name || '').trim()) out.keep_contact = true;
  return out;
}

// The question itself, so the form and the server cannot drift apart. It
// starts unanswered on purpose: a dropdown sitting on the first option
// collects that option by accident, and this one has consequences.
const QUESTION = {
  key: 'practice_stance',
  get label() { return `Where does this ${W().office} stand?`; },
  type: 'choice',
  required: true,
  placeholder: 'Pick the closest one',
  hint: 'This is the part the rest of the app acts on, so it is worth ten seconds.',
  options: Object.entries(STANCES).map(([value, s]) => ({ value, label: s.label, hint: s.hint })),
};

module.exports = { STANCES, QUESTION, COME_BACK_IN, valid, effectsOf, addDays };
