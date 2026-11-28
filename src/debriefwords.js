// The wording on the debrief a rep fills in after a visit.
//
// The answers themselves are fixed — who was met, how it went, why a practice
// did not move — because stages, follow-ups and points all act on them (see
// src/debriefform.js and src/stages.js). What a manager can change is how each
// answer is worded on the phone, and add questions of their own, which are
// stored with the visit and read back on its record but drive nothing.
//
// {office}, {contact}, {referral} and {product} in any wording are replaced
// with the account's words at the time the form is drawn.
//
// Pure: no database. The settings row is merged over these defaults.

const DEFAULTS = {
  questions: {
    met_who: 'Who did you get in front of?',
    went: 'How did it go?',
    caller_info: "Was the caller's info right?",
    unanswered: "Questions you couldn't answer",
    next_step: 'Next step',
    visit_type: 'What kind of visit?',
    booked: 'What did you book?',
    no_move: "Why didn't it move?",
  },
  options: {
    met_who: {
      coordinator: 'Decision-maker',
      prescriber: '{Contact} on our list',
      office_manager: 'Office manager / staff',
      front_desk: 'Front desk only',
    },
    went: { good: 'Good', ok: 'OK', poor: 'Poor' },
    caller_info: { right: 'Yes', partly: 'Partly', wrong: 'No' },
    next_step: {
      revisit: 'Follow-up visit next rotation',
      has_patient: 'They have a {referral} for us — send to intake',
      send_info: 'Send info, no visit',
      not_a_fit: 'Not a fit, stop visiting',
    },
    visit_type: { drop_in: 'Drop-in', booked_meeting: 'Booked meeting', lunch: 'Lunch' },
    booked: {
      '': 'Nothing booked',
      revisit: 'Follow-up visit',
      lunch: 'Lunch-and-learn',
      in_service: 'Training session',
      meeting: 'Meeting with the {contact}',
    },
    no_move: {
      next_step_booked: 'Next step booked',
      right_person_out: 'Right person out',
      not_interested: 'Not interested',
      infuses_everything: 'Does it all in-house',
      uses_another_provider: 'Uses a competitor',
      other: 'Other',
    },
  },
  // The four qualifying questions a caller or rep asks about a practice.
  // Each has the question as asked and a short form for the practice sheet.
  qualify: {
    in_house: 'Do they do this in-house?',
    in_house_short: 'In-house?',
    in_house_detail: 'Which products',
    wait: 'How far out are they booked?',
    wait_short: 'Wait',
    sends_to: 'Who do they send to now?',
    sends_to_short: 'Send out to',
    forced_out: 'Does anything force them to send it out?',
    forced_out_short: 'What forces it out',
  },
  // Questions a manager adds: [{ key, label, type: 'text'|'choice', options }]
  extra: [],
};

const tidy = (s, max = 120) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);

/** Merge a saved row over the defaults. Unknown keys are dropped. */
function merge(saved) {
  const s = saved && typeof saved === 'object' ? saved : {};
  const out = JSON.parse(JSON.stringify(DEFAULTS));
  const q = s.questions && typeof s.questions === 'object' ? s.questions : {};
  for (const k of Object.keys(out.questions)) if (tidy(q[k])) out.questions[k] = tidy(q[k]);
  const o = s.options && typeof s.options === 'object' ? s.options : {};
  for (const g of Object.keys(out.options)) {
    const og = o[g] && typeof o[g] === 'object' ? o[g] : {};
    for (const k of Object.keys(out.options[g])) if (tidy(og[k])) out.options[g][k] = tidy(og[k]);
  }
  const qf = s.qualify && typeof s.qualify === 'object' ? s.qualify : {};
  for (const k of Object.keys(out.qualify)) if (tidy(qf[k])) out.qualify[k] = tidy(qf[k]);
  out.extra = checkExtra(s.extra).value || [];
  return out;
}

function checkExtra(list) {
  if (list == null) return { value: [] };
  if (!Array.isArray(list)) return { error: 'Extra questions must be a list.' };
  if (list.length > 10) return { error: 'Ten extra questions at most — a debrief a rep skips is no debrief.' };
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const label = tidy(raw && raw.label);
    if (!label) continue;
    let key = tidy(raw.key, 40).toLowerCase().replace(/[^a-z0-9_]/g, '_')
      || label.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 40);
    while (seen.has(key)) key += '_';
    seen.add(key);
    const type = raw.type === 'choice' ? 'choice' : 'text';
    const options = type === 'choice'
      ? (Array.isArray(raw.options) ? raw.options : String(raw.options || '').split(/\n|,/))
        .map((x) => tidy(x, 60)).filter(Boolean).slice(0, 8)
      : [];
    if (type === 'choice' && options.length < 2) {
      return { error: `"${label}" needs at least two answers to choose from.` };
    }
    out.push({ key, label, type, options });
  }
  return { value: out };
}

/** Check a save from the screen; returns { value } (the row to store) or { error }. */
function check(body) {
  const b = body && typeof body === 'object' ? body : {};
  const extra = checkExtra(b.extra);
  if (extra.error) return extra;
  const merged = merge({ ...b, extra: extra.value });
  return { value: merged };
}

/** Clean the extra answers a rep sent, against the questions as they stand. */
function cleanAnswers(answers, saved) {
  const qs = merge(saved).extra;
  const a = answers && typeof answers === 'object' ? answers : {};
  const out = {};
  for (const q of qs) {
    const v = tidy(a[q.key], 1000);
    if (!v) continue;
    if (q.type === 'choice' && !q.options.includes(v)) continue;
    out[q.key] = v;
  }
  return out;
}

module.exports = { DEFAULTS, merge, check, cleanAnswers };
