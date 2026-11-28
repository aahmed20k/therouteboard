// The 2.0 debrief's vocabulary, and what each answer means to the parts of
// the app that were written against the old form.
//
// This is a translation table between two versions of one screen, not a thing
// the app believes about practices — that lives in stance.js. It sits in its
// own file for one reason: more than one place has to agree about it. The
// encounter route derives the old fields from these when a visit is saved,
// and the points add-on has to predict the same derivation to tell a rep what
// the visit is about to earn before they press Save. Two copies of this map
// would drift, and the way it would show is the worst way: the button
// promising points the ledger then does not pay.
//
// Pure data. No database, no clock, nothing to require.

const { words: W } = require('./terms');

// What the four buttons on the form send, plus the closed door.
const MET_WHO = ['prescriber', 'coordinator', 'office_manager', 'front_desk', 'nobody'];
const WENT = ['good', 'ok', 'poor'];
const CALLER_INFO = ['right', 'partly', 'wrong'];
const NEXT_STEP = ['revisit', 'has_patient', 'send_info', 'not_a_fit'];

// Who you got in front of, in the words the outcome column already uses. A
// prescriber and a referral coordinator are the two the outcome treats as the
// decision-maker; an office manager and a front desk are staff; nobody is the
// closed door.
const MET_TO_OUTCOME = {
  prescriber: 'prescriber',
  coordinator: 'coordinator',
  office_manager: 'staff',
  front_desk: 'staff',
  nobody: 'closed',
};

// The same answer as a role, in words.
//
// The old form had a free-text "who did you speak with" and the rep typed a
// role into it. Anything keeping score reads that text to decide whether
// getting past the front desk was worth something. 2.0 replaced the text box
// with four buttons and sent no role at all, so that reader got null and the
// largest per-visit award stopped firing — silently, because a visit with no
// decision-maker award looks exactly like a visit where the rep only reached
// the front desk.
//
// So these are plain role names, the ones a rep would have typed. Nothing
// here decides what any of them is worth: this file says who was met, and
// whatever is keeping score decides what that earns. If an office manager
// should or should not count, that is a change where the scoring lives and
// not a change here.
const MET_TO_ROLE = {
  prescriber: 'physician',
  coordinator: 'referral coordinator',
  office_manager: 'office manager',
  front_desk: 'front desk',
  nobody: null,
};

// What happens next, as a stance. The stance decides the revisit date and
// whether intake is told to expect something, which is the whole reason for
// asking: revisit means come back on the cadence, has_patient means a referral
// is coming, send info means interested without a visit booked, not a fit
// means stop for a while rather than for ever — see the note in stance.js on
// why nothing here is marked dead.
const NEXT_TO_STANCE = {
  revisit: 'interested',
  has_patient: 'has_patient',
  send_info: 'interested',
  not_a_fit: 'not_now',
};

const WENT_LABEL = { good: 'Well', ok: 'Mixed', poor: 'Poorly' };

// ------------------------------------------------------- the stage answers ---
//
// Added for practice progression. They live here for the reason the rest of
// this file does: the form, the server and src/stages.js all have to agree
// about the words, and the form has to predict what the server will do with
// them before anybody presses Save.

// What kind of visit this was. The only field in the app that can say a
// booked meeting actually happened rather than merely being in a diary,
// which is what makes "engaged" knowable.
const VISIT_TYPE = ['drop_in', 'booked_meeting', 'lunch'];
const VISIT_TYPE_LABEL = {
  drop_in: 'Drop-in',
  booked_meeting: 'Booked meeting',
  lunch: 'Lunch',
};

// What they booked for next time. Deliberately not NEXT_STEP, which is a
// stance — revisit / they have a patient / send info / not a fit — and
// decides the cadence date. This is a commitment with a day attached, and a
// visit can truthfully be both. The form labels them "Next step" and "What
// did you book?" so they cannot be read as the same question.
const BOOKED_KIND = ['revisit', 'lunch', 'in_service', 'meeting'];
const BOOKED_KIND_LABEL = {
  revisit: 'Follow-up visit',
  lunch: 'Lunch-and-learn',
  in_service: 'In-service',
  get meeting() { return `Meeting with the ${W().contact}`; },
};

// Why the visit did not move the practice along. Only asked when the rep's
// own answers cannot advance the stage — asking on every visit would train
// people to pick the first option.
const NO_MOVE_REASON = ['next_step_booked', 'right_person_out', 'not_interested',
  'infuses_everything', 'uses_another_provider', 'other'];
const NO_MOVE_REASON_LABEL = {
  next_step_booked: 'Next step booked',
  right_person_out: 'Right person out',
  not_interested: 'Not interested',
  infuses_everything: 'Infuses everything',
  uses_another_provider: 'Uses another provider',
  other: 'Other',
};

module.exports = {
  MET_WHO, WENT, CALLER_INFO, NEXT_STEP,
  MET_TO_OUTCOME, MET_TO_ROLE, NEXT_TO_STANCE, WENT_LABEL,
  VISIT_TYPE, VISIT_TYPE_LABEL,
  BOOKED_KIND, BOOKED_KIND_LABEL,
  NO_MOVE_REASON, NO_MOVE_REASON_LABEL,
};
