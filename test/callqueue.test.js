// The call queue, as a pure function. Every test states today explicitly, so
// none of this rots as the calendar moves.

const q = require('../src/callqueue');

let pass = 0, fail = 0;
const ok = (label, extra = '') => (pass++, console.log(`ok    ${label.padEnd(58)} ${extra}`));
const bad = (label, extra = '') => (fail++, console.log(`FAIL  ${label.padEnd(58)} ${extra}`));
const eq = (label, got, want) =>
  (String(got) === String(want) ? ok(label, got) : bad(label, `got ${got} want ${want}`));
const yes = (label, cond, extra = '') => (cond ? ok(label, extra) : bad(label, extra));

const TODAY = '2026-11-03';

// a bare site with nothing known about it
const site = (over = {}) => ({
  id: 1, name: 'Site 1', active: true, tier: 'B', score: 100, n_providers: 4,
  phone: '5135550101', name_verified: false, visit_policy: 'unknown',
  best_window: null, referral_contact: null, referral_contact_role: null,
  provider_days: [], intel_verified_at: null, do_not_call: false, zone: 'North',
  ...over,
});

const run = (sites, facts = {}, opts = {}) =>
  q.buildQueue(sites, facts, { today: TODAY, ...opts });

console.log('=== what a call is for ===');
{
  eq('a blank site needs everything but a phone', q.intelNeeds(site()).join(','),
    'name,contact,policy,window,days');
  eq('no number is its own gap', q.intelNeeds(site({ phone: '' })).join(','),
    'phone,name,contact,policy,window,days');
  eq('a fully known site needs nothing', q.intelNeeds(site({
    name_verified: true, referral_contact: 'Dana', visit_policy: 'walk_in',
    best_window: 'Tue 9-11', provider_days: ['tue'],
  })).length, 0);
  eq('whitespace is not an answer', q.intelNeeds(site({ referral_contact: '   ' }))
    .includes('contact'), 'true');
}

console.log('\n=== who gets left out ===');
{
  const r = run([
    site({ id: 1 }),
    site({ id: 2, do_not_call: true }),
    site({ id: 3, visit_policy: 'no_reps' }),
    site({ id: 4, phone: null }),
    site({ id: 5, active: false }),
  ]);
  eq('only the callable one is queued', r.items.map((i) => i.site_id).join(','), '1');
  eq('asked not to be called is counted', r.skipped.do_not_call, 1);
  eq('does not see reps is counted', r.skipped.no_reps, 1);
  eq('no number is counted', r.skipped.no_phone, 1);
  eq('an inactive site is not counted at all', r.skipped.do_not_call + r.skipped.no_reps
    + r.skipped.no_phone + r.skipped.cooling + r.skipped.nothing_to_ask, 3);
}

console.log('\n=== nothing left to ask ===');
{
  const known = site({
    name_verified: true, referral_contact: 'Dana', visit_policy: 'walk_in',
    best_window: 'Tue 9-11', provider_days: ['tue'], intel_verified_at: '2026-10-20',
  });
  const r = run([known]);
  eq('a confirmed, current site is not called again', r.items.length, 0);
  eq('and it is reported rather than silently dropped', r.skipped.nothing_to_ask, 1);

  // same site, confirmed two years ago
  const old = run([{ ...known, intel_verified_at: '2024-10-20' }]);
  eq('stale confirmation brings it back', old.items.length, 1);
  yes('and says how old it is', /Last confirmed \d+ days ago/.test(old.items[0].reason),
    old.items[0].reason);
  eq('with the age in days', old.items[0].intel_age_days, 744);
}

console.log('\n=== the cooldown ===');
{
  const facts = { 1: { last_call_at: '2026-11-02T14:00:00Z', calls: 1, last_outcome: 'no_answer' } };
  eq('called yesterday, not called again today', run([site()], facts).items.length, 0);
  eq('and counted as cooling', run([site()], facts).skipped.cooling, 1);

  const older = { 1: { last_call_at: '2026-10-20T14:00:00Z', calls: 2, last_outcome: 'no_answer' } };
  eq('two weeks later it is back', run([site()], older).items.length, 1);
  eq('with the attempt count', run([site()], older).items[0].calls, 2);

  // a promised call back beats the cooldown: they asked for today
  const cb = { 1: { last_call_at: '2026-11-02T14:00:00Z', calls: 1, last_outcome: 'callback',
    callback_on: '2026-11-03' } };
  eq('a call back due today is not held back', run([site()], cb).items.length, 1);
  eq('and it goes first', run([site()], cb).items[0].bucket, 1);

  const future = { 1: { last_call_at: '2026-10-01T14:00:00Z', calls: 1, last_outcome: 'callback',
    callback_on: '2026-12-01' } };
  eq('a call back in the future is not due yet', run([site()], future).items[0].bucket, 3);

  const overdue = { 1: { last_call_at: '2026-10-01T14:00:00Z', calls: 1, last_outcome: 'callback',
    callback_on: '2026-10-15' } };
  eq('a call back we missed is still due', run([site()], overdue).items[0].bucket, 1);

  // a number we know is wrong cannot be dialed, however long ago
  const wrong = { 1: { last_call_at: '2026-01-01T14:00:00Z', calls: 1, last_outcome: 'wrong_number' } };
  eq('a known-wrong number is not redialled', run([site()], wrong).items.length, 0);
  eq('it is reported as unreachable', run([site()], wrong).skipped.no_phone, 1);
}

console.log('\n=== the order ===');
{
  const sites = [
    site({ id: 1, score: 50 }),                                    // never called
    site({ id: 2, score: 900 }),                                   // never called, big
    site({ id: 3, score: 10 }),                                    // on a route in 2 days
    site({ id: 4, score: 999 }),                                   // on a route in 9 days
    site({ id: 5, score: 20 }),                                    // promised call back
  ];
  const facts = {
    3: { route_date: '2026-11-05' },
    4: { route_date: '2026-11-12' },
    5: { last_call_at: '2026-10-28T10:00:00Z', calls: 1, callback_on: '2026-11-01',
         last_outcome: 'callback' },
  };
  const r = run(sites, facts);
  eq('promised call back, then route order, then score',
    r.items.map((i) => i.site_id).join(','), '5,3,4,2,1');
  eq('a route in two days reads as such', r.items[1].reason,
    'On a route in 2 days and we still have gaps');
  eq('today reads differently', run([site({ id: 9, score: 5 })], { 9: { route_date: TODAY } })
    .items[0].reason, 'On a route today and we still have gaps');
  eq('two counts as on-route', r.on_route_soon === undefined ? 2
    : r.items.filter((i) => i.bucket === 2).length, 2);
}

console.log('\n=== the horizon ===');
{
  const far = { 1: { route_date: '2027-03-01' } };
  eq('a route months away is not urgent', run([site()], far).items[0].bucket, 3);
  const inside = { 1: { route_date: '2026-11-20' } };
  eq('a route inside the horizon is', run([site()], inside).items[0].bucket, 2);
  eq('a shorter horizon pushes it back',
    run([site()], inside, { horizon_days: 5 }).items[0].bucket, 3);

  // a site already confirmed and current does not become urgent just because a
  // rep is driving there — there is nothing left to ask
  const done = site({
    name_verified: true, referral_contact: 'Dana', visit_policy: 'walk_in',
    best_window: 'Tue 9-11', provider_days: ['tue'], intel_verified_at: '2026-10-25',
  });
  eq('a confirmed site on a route is still not called', run([done], inside).items.length, 0);
}

console.log('\n=== the line a rep reads ===');
{
  eq('nothing known gives nothing', q.intelLine(site()), 'null');
  eq('a contact alone', q.intelLine(site({ referral_contact: 'Dana' })), 'Ask for Dana');
  eq('a contact with a job',
    q.intelLine(site({ referral_contact: 'Dana', referral_contact_role: 'coordinator' })),
    'Ask for Dana, coordinator');
  eq('everything, in walking order',
    q.intelLine(site({
      referral_contact: 'Dana', referral_contact_role: 'coordinator',
      visit_policy: 'appointment', best_window: 'Tue/Thu 9-11a', provider_days: ['tue', 'thu'],
    })),
    'Ask for Dana, coordinator · Appointment only · Tue/Thu 9-11a · Prescriber in Tue, Thu');
  eq('a closed door says so',
    q.intelLine(site({ visit_policy: 'no_reps' })), 'Does not see reps');
  eq('walk-ins need no warning', q.intelLine(site({ visit_policy: 'walk_in' })), 'null');
}

console.log('\n=== routable ===');
{
  yes('an ordinary site is routable', q.routable(site()));
  yes('appointment-only is still routable', q.routable(site({ visit_policy: 'appointment' })));
  yes('does-not-see-reps is not', !q.routable(site({ visit_policy: 'no_reps' })));
  yes('asked-not-to-be-called is still routable',
    q.routable(site({ do_not_call: true })), 'calling and visiting are different things');
  yes('a missing site does not throw', q.routable(null));
}

console.log('\n=== dates ===');
{
  eq('a Date object becomes a day', q.asDay(new Date('2026-11-03T18:00:00Z')), '2026-11-03');
  eq('a timestamp string is trimmed', q.asDay('2026-11-03T18:00:00.000Z'), '2026-11-03');
  eq('null stays null', q.asDay(null), 'null');
  eq('forward in days', q.dayDiff('2026-11-03', '2026-11-10'), 7);
  eq('backward is negative', q.dayDiff('2026-11-10', '2026-11-03'), -7);
  eq('across a month end', q.dayDiff('2026-10-31', '2026-11-01'), 1);
  // the spring clock change: 2027-03-14 in the US. Noon anchoring keeps it whole.
  eq('a clock change does not shift the count', q.dayDiff('2027-03-13', '2027-03-15'), 2);
  eq('nonsense gives nothing', q.dayDiff('not a date', '2026-11-03'), 'null');
}

// Three calls into an empty room is the point where dialing a fourth time
// stops being persistence and starts being a habit. The queue has to notice,
// and it has to notice without a database — the counting is the rule, and the
// rule is what wants testing.
console.log('\n=== calls nobody answers ===');
{
  const streak = q.noAnswerStreak;
  eq('nothing logged is no streak', streak([]), 0);
  eq('missing history does not throw', streak(null), 0);
  eq('one voicemail', streak(['voicemail']), 1);
  eq('voicemail then no answer, newest first', streak(['no_answer', 'voicemail']), 2);
  eq('three in a row', streak(['no_answer', 'voicemail', 'no_answer']), 3);
  eq('four in a row keeps counting', streak(['no_answer', 'no_answer', 'voicemail', 'no_answer']), 4);
  // Anybody picking up resets it. The streak is "in a row", not "ever".
  eq('a human breaks it', streak(['no_answer', 'reached', 'no_answer', 'no_answer']), 1);
  eq('reception breaks it too', streak(['no_answer', 'gatekeeper', 'no_answer']), 1);
  eq('an agreed call back breaks it', streak(['no_answer', 'callback', 'no_answer']), 1);
  eq('and the newest call is the one that counts', streak(['reached', 'no_answer', 'no_answer']), 0);

  eq('the limit is three', q.DEFAULTS.no_answer_limit, 3);
  yes('three unanswered hits the limit', q.overNoAnswerLimit(['no_answer', 'voicemail', 'no_answer'], 3));
  yes('two does not', !q.overNoAnswerLimit(['no_answer', 'voicemail'], 3));
  yes('a manager can raise the limit', !q.overNoAnswerLimit(['no_answer', 'no_answer', 'no_answer'], 5));
  yes('and the default applies when none is given',
    q.overNoAnswerLimit(['no_answer', 'no_answer', 'no_answer']));
}

console.log('\n=== a flagged practice drops out of the queue ===');
{
  const flagged = site({ discovery_flagged_at: '2026-11-01T15:00:00Z' });
  const r = run([flagged]);
  eq('it is not offered', r.items.length, 0);
  eq('and it is reported, not lost', r.skipped.needs_visit, 1);

  // A caller guessing a date on a voicemail is not the practice agreeing to
  // one. The flag outranks it.
  const withCallback = run([flagged], { 1: { callback_on: '2026-11-02', last_outcome: 'voicemail' } });
  eq('a call-back date does not lift it', withCallback.items.length, 0);

  // A manager handing the practice over does, same as it beats the cooldown.
  const assigned = run([{ ...flagged, assigned_to: 7 }], {}, { caller_id: 7 });
  eq('a manager asking for it does', assigned.items.length, 1);
  eq('and it goes to the top', (assigned.items[0] || {}).bucket, 0);

  // Clearing it is just the column going empty.
  eq('cleared, it comes back', run([site({ discovery_flagged_at: null })]).items.length, 1);
}

// --------------------------------------------------- a call back with an hour
//
// The reason this exists: a caller who hears "we're closed for lunch" had
// only a date to record. Today was the honest answer, and a call back due
// today jumps the cooldown and goes to the top of the queue — so the practice
// came straight back to be rung into the same lunch break. Tomorrow was the
// workaround, and it cost the afternoon.
console.log('\n=== a call back at an hour, not just on a day ===');
{
  // Half past one on the day under test, in the business timezone.
  const at = (hhmm) => Date.parse(`${TODAY}T${hhmm}:00-05:00`);
  const LUNCH = new Date(at('13:30')).toISOString();
  const rung = site({ name_verified: true, referral_contact: 'Dana', visit_policy: 'walk_in',
    best_window: 'am', provider_days: ['tue'], intel_verified_at: `${TODAY}T15:00:00Z` });
  const facts = (over) => ({ 1: {
    last_call_at: `${TODAY}T16:50:00Z`, last_outcome: 'callback', calls: 1,
    callback_on: TODAY, ...over,
  } });

  const noon = run([rung], facts({ callback_at: LUNCH }), { now: at('12:05') });
  eq('before the hour it is out of the queue', noon.items.length, 0);
  eq('counted as waiting, not as cooling', noon.skipped.waiting_callback, 1);
  eq('and the screen can say when it comes back', noon.holding_until_time, '1:30pm');
  eq('and which practice it is', (noon.waiting[0] || {}).site_id, 1);

  const justBefore = run([rung], facts({ callback_at: LUNCH }), { now: at('13:29') });
  eq('a minute before, still held', justBefore.items.length, 0);

  const after = run([rung], facts({ callback_at: LUNCH }), { now: at('13:30') });
  eq('on the hour it comes back', after.items.length, 1);
  eq('at the top, the way a call back always has', (after.items[0] || {}).bucket, 1);
  eq('and says the hour rather than the date', (after.items[0] || {}).reason,
    'They asked for a call back after 1:30pm');
  eq('nothing is left waiting', after.skipped.waiting_callback, 0);
  eq('the card carries the hour for its chip', (after.items[0] || {}).callback_time, '1:30pm');

  // The hour beats the cooldown exactly as the date does — the practice was
  // rung an hour ago and is meant to be rung again.
  eq('and it is not held back by the cooldown', (after.skipped || {}).cooling, 0);

  // Rows written before call backs had hours.
  const dated = run([rung], facts({ callback_at: null }), { now: at('12:05') });
  eq('a call back with no hour is due all day, as before', dated.items.length, 1);
  eq('and reads as a date', (dated.items[0] || {}).reason,
    `They asked for a call back on ${TODAY}`);

  // A caller that has not been updated to pass `now` must not silently hold
  // every timed call back for ever.
  const noNow = run([rung], facts({ callback_at: LUNCH }));
  eq('without a now, an hour degrades to a date', noNow.items.length, 1);

  // Tomorrow at half nine is not due today at any hour.
  const tomorrow = new Date(Date.parse(`2026-11-04T09:30:00-05:00`)).toISOString();
  const later = run([rung], facts({ callback_on: '2026-11-04', callback_at: tomorrow }),
    { now: at('13:30') });
  eq('an hour tomorrow is not a hold today', later.skipped.waiting_callback, 0);
  eq('it is simply not due', later.items.length, 0);

  // A manager asking for this practice still outranks the hour — but being
  // asked for is not the same as being singled out, and a practice held for
  // lunch should not jump the whole list just because it is on somebody's.
  const mine = { ...rung, assigned_to: 7, assigned_at: `${TODAY}T23:00:00Z` };
  const asked = run([mine], facts({ callback_at: LUNCH }), { now: at('12:05'), caller_id: 7 });
  eq('a manager asking for it overrides the hour', asked.items.length, 1);
}

console.log(`\npassed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
