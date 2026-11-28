// No patient details in Route Board.
//
// The rule has been in the schema from the start — there is no column for a
// patient anywhere — but there are four boxes a person can type anything
// into: a referral note, a visit note, the debrief, and now a message. A live
// check found a date of birth, a social security number and an MRN sitting in
// three of them, typed by people doing their best in a hurry.
//
// This is a soft guard, and the word matters. It is not a compliance control
// and must not be sold as one: anybody determined to type a patient's name
// still can, because no pattern catches "Mrs Alvarez's son". What it catches
// is the three shapes that are unmistakably a patient record, pasted or
// retyped out of a fax, and it stops them at the box with a sentence that
// says why.
//
// The hard part is not catching things. It is not catching the things that
// belong here, because a guard that cries wolf is a guard people learn to
// work around — and the workaround is always worse than the thing it
// replaced. So the patterns are deliberately narrow, and the test file lists
// the phone numbers, visit dates and NPIs that must sail through.

const { words: W } = require('./terms');

const RULES = [
  {
    name: 'ssn',
    // Nine digits as three-two-four. Unambiguous: nothing in this app's work
    // is written that way. Phone numbers are 3-3-4 and NPIs are ten in a row.
    re: /\b\d{3}-\d{2}-\d{4}\b/,
    says: 'that looks like a social security number',
  },
  {
    name: 'dob',
    // A date is only a problem next to the words that make it a person's.
    // "Visited 03/14/2026" is the whole point of the app; "DOB 03/14/1961" is
    // a patient record. The gap allows "DOB:", "d.o.b. -", "born on".
    re: /\b(d\.?o\.?b\.?|date of birth|born(?: on)?)\b[^A-Za-z0-9]{0,12}(\d{1,4}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{2,4})/i,
    says: 'that looks like a date of birth',
  },
  {
    name: 'mrn',
    // The letters MRN next to a number. On its own "mrn" is not a word
    // anybody uses by accident.
    re: /\bmrn\b[^A-Za-z0-9]{0,8}\d{3,}/i,
    says: 'that looks like a medical record number',
  },
];

// Built when needed, so it says the account's word for an office.
const sentence = () => 'No patient details in Route Board — no names, dates of birth, '
  + `member or record numbers. Write about the ${W().office} instead.`;

/**
 * Look at a piece of free text.
 *
 * @returns {null|{rule:string, says:string, message:string}} null when it is fine
 */
function check(text) {
  const s = String(text == null ? '' : text);
  if (!s.trim()) return null;
  for (const r of RULES) {
    if (r.re.test(s)) {
      return { rule: r.name, says: r.says, message: `${sentence()} (${r.says})` };
    }
  }
  return null;
}

/**
 * The first problem across several fields, for an endpoint that takes more
 * than one box. Values that are not strings are skipped rather than
 * stringified: a number is not free text.
 */
// The first of several fields that trips a rule, or null.
//
// A string is accepted as well as a list, because the two are easy to confuse
// at a call site and the failure is silent and the wrong way round: a string
// iterates one character at a time, every character passes, and the caller
// gets null — a field that looks checked and is not. Better to handle it than
// to have that go unnoticed again.
function first(values) {
  const list = typeof values === 'string' ? [values] : values;
  for (const v of list || []) {
    if (typeof v !== 'string') continue;
    const hit = check(v);
    if (hit) return hit;
  }
  return null;
}

/** Every string in an object, one level deep — for a debrief's answers. */
function inObject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  return first(Object.values(obj));
}

module.exports = {
  RULES, check, first, inObject,
  get SENTENCE() { return sentence(); },
};
