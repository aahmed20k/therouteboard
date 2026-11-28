// How far a practice has got with us.
//
// The rule that matters most here is the one the form depends on: what the
// browser predicts a debrief will do must be what the server then does. Both
// call the same function, and these tests pin its answers so that staying
// true is not a matter of nobody having touched it lately.
//
// Pure functions over plain objects: no database, no clock, no server.

const st = require('../src/stages');

let pass = 0; let fail = 0;
const is = (name, got, want) => {
  const g = JSON.stringify(got); const w = JSON.stringify(want);
  if (g === w) { console.log(`ok    ${name.padEnd(62)} ${g}`); pass += 1; } else {
    console.log(`FAIL  ${name.padEnd(62)} got ${g} want ${w}`); fail += 1;
  }
};

const site = (over = {}) => ({ stage: st.UNKNOWN, stage_since: null, stage_hold: null, ...over });

// All four answered, for the cases that need a qualified practice.
const QUAL = {
  qual_in_house: 'some',
  qual_chair_wait: 'about 3 weeks',
  qual_sends_to: 'right',
  qual_forced_out: 'Anthem',
};

console.log('=== who counts as a named contact ===');
is('a prescriber with a name', st.isNamed('prescriber', 'Dr Patel'), true);
is('a coordinator with a name', st.isNamed('coordinator', 'Donna'), true);
is('an office manager with a name', st.isNamed('office_manager', 'Ray'), true);
is('the front desk, named, is not', st.isNamed('front_desk', 'Kim'), false);
is('nobody, named, is not', st.isNamed('nobody', 'Kim'), false);
is('a prescriber with no name is not', st.isNamed('prescriber', ''), false);
is('a prescriber with blanks for a name is not', st.isNamed('prescriber', '   '), false);

console.log('\n=== the four questions ===');
is('all four answered', st.isQualified(QUAL), true);
is('three of four is not qualified', st.isQualified({ ...QUAL, qual_forced_out: '' }), false);
is('an empty chair wait is not answered', st.isQualified({ ...QUAL, qual_chair_wait: '  ' }), false);
is('"wrong" still counts as answered',
  st.isQualified({ ...QUAL, qual_sends_to: 'wrong' }), true);
is('nothing answered', st.isQualified({}), false);
is('what is missing, in form order', st.missingQuestions({ qual_sends_to: 'right' }),
  ['whether they infuse in-house', 'how far out their chairs are booked',
    'which insurers force them out']);

console.log('\n=== the stage the evidence earns ===');
is('nothing at all', st.earnedStage({}), st.UNKNOWN);
is('a named contact', st.earnedStage({ has_named_contact: true }), st.CONTACT_NAMED);
is('qualified', st.earnedStage({ qualified: true }), st.QUALIFIED);
is('a meeting that happened', st.earnedStage({ has_held_meeting: true }), st.ENGAGED);
is('one referral', st.earnedStage({ referrals_total: 1 }), st.FIRST_REFERRAL);
is('two referrals, both recent',
  st.earnedStage({ referrals_total: 2, referrals_in_window: 2 }), st.REPEAT_REFERRER);
is('two referrals, only one recent, is not repeat',
  st.earnedStage({ referrals_total: 2, referrals_in_window: 1 }), st.FIRST_REFERRAL);
is('stages can be skipped — a referral with nothing before it',
  st.earnedStage({ referrals_total: 1, has_named_contact: false }), st.FIRST_REFERRAL);
is('a declined referral still counts: the caller counts rows, not statuses',
  st.earnedStage({ referrals_total: 1 }), st.FIRST_REFERRAL);

console.log('\n=== upward only ===');
is('a named contact moves an unknown practice',
  st.nextStage(st.UNKNOWN, { has_named_contact: true }), st.CONTACT_NAMED);
is('the same evidence twice moves nothing',
  st.nextStage(st.CONTACT_NAMED, { has_named_contact: true }), null);
is('an engaged practice does not slide back when a visit goes badly',
  st.nextStage(st.ENGAGED, { has_named_contact: true, qualified: true }), null);
is('a referral jumps an unknown practice straight to first referral',
  st.nextStage(st.UNKNOWN, { referrals_total: 1 }), st.FIRST_REFERRAL);

console.log('\n=== a manager setting it by hand ===');
is('no reason is refused', st.setByHand(st.ENGAGED, st.QUALIFIED, '').ok, false);
is('blanks are not a reason', st.setByHand(st.ENGAGED, st.QUALIFIED, '   ').ok, false);
is('setting it where it already is is refused',
  st.setByHand(st.ENGAGED, st.ENGAGED, 'because').ok, false);
is('downward is allowed, with a reason',
  st.setByHand(st.ENGAGED, st.CONTACT_NAMED, 'coordinator left, starting again'),
  { ok: true, from: st.ENGAGED, to: st.CONTACT_NAMED, reason: 'coordinator left, starting again' });
is('the reason is trimmed',
  st.setByHand(st.QUALIFIED, st.ENGAGED, '  lunch happened  ').reason, 'lunch happened');
is('out of range is clamped, not accepted as given',
  st.setByHand(st.UNKNOWN, 99, 'why').to, st.MAX_STAGE);

console.log('\n=== what the debrief says it will do ===');
const d = (draft, s = {}, facts = {}) => st.debriefEffect(draft, site(s), facts);

is('a named coordinator moves an unknown practice',
  d({ met_who: 'coordinator', met_name: 'Donna' }).moved, true);
is('and says so',
  d({ met_who: 'coordinator', met_name: 'Donna' }).line, 'Moves to Contact named.');
is('the front desk does not move it',
  d({ met_who: 'front_desk', met_name: 'Kim' }).moved, false);
is('and the form must ask why',
  d({ met_who: 'front_desk', met_name: 'Kim' }).requireReason, true);
is('and tells the rep what would have',
  d({ met_who: 'front_desk', met_name: 'Kim' }).line,
  'Stays at Unknown. Getting a name and a role for somebody past the front desk '
  + 'moves them to Contact named.');

is('at Contact named, the unanswered questions are named',
  d({ met_who: 'coordinator', met_name: 'Donna' },
    { stage: st.CONTACT_NAMED, qual_sends_to: 'right' }).line,
  'Stays at Contact named. Answering whether they infuse in-house, how far out their '
  + 'chairs are booked and which insurers force them out moves them to Qualified.');

is('a lunch that happened moves a qualified practice',
  d({ met_who: 'coordinator', met_name: 'Donna', visit_type: 'lunch' },
    { stage: st.QUALIFIED, ...QUAL }).to, st.ENGAGED);
is('a drop-in does not',
  d({ met_who: 'coordinator', met_name: 'Donna', visit_type: 'drop_in' },
    { stage: st.QUALIFIED, ...QUAL }).moved, false);
is('and the line names what was booked',
  d({ met_who: 'coordinator', met_name: 'Donna', visit_type: 'drop_in',
    booked_kind: 'lunch', next_step_on: '2026-12-09' },
  { stage: st.QUALIFIED, ...QUAL }).line,
  'Stays at Qualified. Holding the Dec 9 lunch moves them to Engaged.');

is('past engaged, a visit cannot move it and the rep is not asked why',
  d({ met_who: 'prescriber', met_name: 'Dr Patel' }, { stage: st.ENGAGED }).requireReason, false);
is('and is told what would',
  d({ met_who: 'prescriber', met_name: 'Dr Patel' }, { stage: st.ENGAGED }).line,
  'Stays at Engaged. Only a referral moves it on from here.');
is('a visit never claims a referral stage on its own',
  d({ met_who: 'prescriber', met_name: 'Dr Patel', visit_type: 'lunch' },
    { stage: st.QUALIFIED, ...QUAL }).to, st.ENGAGED);

is('a practice on hold is not asked why it did not move',
  d({ met_who: 'front_desk', met_name: 'Kim' },
    { stage_hold: 'not_a_fit' }).requireReason, false);
is('and says it is on hold',
  d({ met_who: 'front_desk', met_name: 'Kim' }, { stage_hold: 'calls_only' }).line,
  'On hold — calls only. Stage stays at Unknown.');

console.log('\n=== the browser and the server agree ===');
// The whole reason this module is pure. Same draft, same site: the effect the
// form showed is the stage the server writes.
for (const [name, draft, s] of [
  ['a named prescriber', { met_who: 'prescriber', met_name: 'Dr Patel' }, {}],
  ['a lunch at a qualified practice',
    { met_who: 'coordinator', met_name: 'Donna', visit_type: 'lunch' },
    { stage: st.QUALIFIED, ...QUAL }],
  ['a wasted drop-in', { met_who: 'nobody', met_name: '' }, { stage: st.CONTACT_NAMED }],
]) {
  const shown = st.debriefEffect(draft, site(s), {});
  const written = st.nextStage(site(s).stage, {
    has_named_contact: st.isNamed(draft.met_who, draft.met_name),
    qualified: st.isQualified(site(s)),
    has_held_meeting: st.isHeldMeeting(draft.visit_type),
  });
  is(`${name}: form and server land on the same stage`, shown.to, written);
}

console.log('\n=== stalled ===');
const ago = (days) => new Date(Date.UTC(2026, 10, 24) - days * 86400000).toISOString();
const TODAY = new Date(Date.UTC(2026, 10, 24));

is('a practice nobody has visited is not stalled, it is not started',
  st.stalled(site({ stage_since: ago(400) }), { visits_since_stage: 0, cadence_days: 30 }, TODAY),
  null);
is('three visits at the same stage is stalled whatever the clock says',
  (st.stalled(site({ stage_since: ago(5) }),
    { visits_since_stage: 3, cadence_days: 90 }, TODAY) || {}).why, 'visits');
is('tier C at 45 days is not stalled — its cadence is 90',
  st.stalled(site({ stage_since: ago(45) }), { visits_since_stage: 1, cadence_days: 90 }, TODAY),
  null);
is('tier C at 185 days is',
  (st.stalled(site({ stage_since: ago(185) }),
    { visits_since_stage: 1, cadence_days: 90 }, TODAY) || {}).why, 'days');
is('tier A at 30 days is stalled — two 14-day cadences have passed',
  (st.stalled(site({ stage_since: ago(30) }),
    { visits_since_stage: 1, cadence_days: 14 }, TODAY) || {}).why, 'days');
is('a repeat referrer has nowhere left to stall',
  st.stalled(site({ stage: st.REPEAT_REFERRER, stage_since: ago(400) }),
    { visits_since_stage: 9, cadence_days: 30 }, TODAY), null);
is('a parked practice is not stalled',
  st.stalled(site({ stage_since: ago(400), stage_hold: 'not_a_fit' }),
    { visits_since_stage: 9, cadence_days: 30 }, TODAY), null);

console.log('\n=== lapsed ===');
is('a practice that never referred cannot lapse',
  st.lapsed(site({ stage: st.QUALIFIED }), { last_referral_at: ago(400) }, TODAY), null);
is('89 days is not lapsed',
  st.lapsed(site({ stage: st.FIRST_REFERRAL }), { last_referral_at: ago(89) }, TODAY), null);
is('90 days is',
  (st.lapsed(site({ stage: st.FIRST_REFERRAL }),
    { last_referral_at: ago(90) }, TODAY) || {}).days, 90);
is('a repeat referrer can lapse too',
  (st.lapsed(site({ stage: st.REPEAT_REFERRER }),
    { last_referral_at: ago(120) }, TODAY) || {}).days, 120);
is('a parked practice does not lapse',
  st.lapsed(site({ stage: st.FIRST_REFERRAL, stage_hold: 'calls_only' }),
    { last_referral_at: ago(400) }, TODAY), null);
is('90 days matches what the points add-on calls dormant', st.LAPSED_DAYS, 90);

console.log('\n=== the goal, which the rep reads twice ===');
is('unknown', st.goal(site()), 'Get a name and a role for whoever handles referrals.');
is('named, nothing asked yet',
  st.goal(site({ stage: st.CONTACT_NAMED })),
  'Ask whether they infuse in-house, how far out their chairs are booked, who they '
  + 'send to now and which insurers force them out.');
is('qualified, with a named coordinator and a lunch on the books',
  st.goal(site({ stage: st.QUALIFIED, referral_contact: 'Donna Reyes' }),
    { kind: 'lunch', on: '2026-12-09' }),
  'Hold a lunch or meeting with Donna Reyes. Lunch booked for Dec 9.');
is('qualified with nobody named falls back to the role',
  st.goal(site({ stage: st.QUALIFIED })),
  'Hold a lunch or meeting with the referral coordinator.');
is('engaged', st.goal(site({ stage: st.ENGAGED })), 'Ask for the first referral.');
is('on hold says so, with the reason',
  st.goal(site({ stage: st.ENGAGED, stage_hold: 'not_a_fit',
    stage_hold_reason: 'They infuse everything themselves.' })),
  'On hold — not a fit. They infuse everything themselves.');

console.log('\n=== dates, which must not depend on where the code is running ===');
is('a plain date', st.plainDate('2026-12-09'), 'Dec 9');
is('a timestamp is cut to its day', st.plainDate('2026-01-05T23:30:00Z'), 'Jan 5');
is('nonsense passes through', st.plainDate('soon'), 'soon');
is('nothing is nothing', st.plainDate(null), '');

console.log(`\npassed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
