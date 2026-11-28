// What a practice said, and what the app does about it. Pure: no database and
// no clock, so every test states today.

const st = require('../src/stance');

let pass = 0, fail = 0;
const ok = (label, extra = '') => (pass++, console.log(`ok    ${label.padEnd(58)} ${extra}`));
const bad = (label, extra = '') => (fail++, console.log(`FAIL  ${label.padEnd(58)} ${extra}`));
const eq = (label, got, want) =>
  (String(got) === String(want) ? ok(label, got) : bad(label, `got ${got} want ${want}`));
const yes = (label, cond, extra = '') => (cond ? ok(label, extra) : bad(label, extra));

const TODAY = '2026-11-04';

console.log('=== the four things a practice can say ===');
{
  eq('there are four of them', Object.keys(st.STANCES).length, 4);
  for (const k of ['has_patient', 'interested', 'not_now', 'no_access']) {
    yes(`${k} is one of them`, !!st.STANCES[k]);
    yes(`  and it has words a rep would read`, (st.STANCES[k].label || '').length > 8);
  }
  yes('anything else is not', !st.valid('maybe_later'));
  yes('nor is nothing at all', !st.valid(''));
  yes('nor a near miss', !st.valid('not_interested'));
  yes('the real ones are', st.valid('has_patient') && st.valid('no_access'));
}

console.log('\n=== they have a patient for us ===');
{
  const e = st.effectsOf('has_patient', { today: TODAY });
  eq('the practice becomes a lead', e.lead, 'lead');
  yes('intake is told to expect something', e.tell_intake);
  // No date is invented. Somebody is about to send a referral; a revisit in
  // three weeks is a guess that would sit on the practice looking like a plan.
  eq('and no revisit date is guessed', e.due, 'null');
}

console.log('\n=== interested, but nothing today ===');
{
  const e = st.effectsOf('interested', { today: TODAY });
  eq('come back in three weeks', e.due, '2026-11-25');
  eq('it is not a lead yet', e.lead, 'null');
  yes('and intake hears nothing', !e.tell_intake);

  // The rep standing in the office knows better than the default.
  const own = st.effectsOf('interested', { today: TODAY, due: '2026-11-10' });
  eq('a date the rep set is left alone', own.due, 'null', 'nothing to fill in');
  yes('and nothing else changes', !own.lead && !own.tell_intake);
}

console.log('\n=== not now ===');
{
  const e = st.effectsOf('not_now', { today: TODAY });
  eq('come back in three months', e.due, '2027-02-02');
  // Deliberate: "not now" is not "never". Marking the practice dead here
  // would take it out of the ranking on one receptionist's bad morning.
  eq('the practice is not marked dead', e.lead, 'null');
  const own = st.effectsOf('not_now', { today: TODAY, due: '2026-12-01' });
  eq('and a date the rep set still wins', own.due, 'null');
}

console.log('\n=== never got in front of anyone ===');
{
  const e = st.effectsOf('no_access', { today: TODAY });
  eq('no date is set — the cadence already has this', e.due, 'null');
  eq('nothing about the practice changes', e.lead, 'null');
  yes('and intake hears nothing', !e.tell_intake);

  // A name is the only thing worth having from a visit that got nowhere, so
  // it is kept whether or not the rep remembered to tick the box.
  const named = st.effectsOf('no_access', { today: TODAY, contact_name: 'Dana' });
  yes('a name they did get is kept', named.keep_contact);
  yes('nothing to keep without one', !e.keep_contact);
  // Everywhere else the box decides, so this must not quietly change that.
  yes('and the box still decides elsewhere',
    !st.effectsOf('interested', { today: TODAY, contact_name: 'Dana' }).keep_contact);
}

console.log('\n=== it does not throw at anything ===');
{
  yes('an unknown stance asks for nothing', !st.effectsOf('nonsense', { today: TODAY }).due);
  yes('no stance at all is the same', !st.effectsOf(null, {}).due);
  yes('no options at all does not throw', !st.effectsOf('interested').due);
  eq('a bad date is ignored rather than trusted',
    st.effectsOf('interested', { today: 'not a date' }).due, 'null');
}

console.log('\n=== the question the rep is asked ===');
{
  const q = st.QUESTION;
  eq('it has a key', q.key, 'practice_stance');
  yes('it is required', q.required);
  yes('it is a choice', q.type === 'choice');
  eq('with four answers', (q.options || []).length, 4);
  yes('each carrying a code and words',
    (q.options || []).every((o) => st.valid(o.value) && (o.label || '').length > 8));
  // A select that starts on an answer collects that answer by accident, and
  // this one has consequences, so it starts on nothing.
  yes('and it starts unanswered', !!q.placeholder);
}

console.log(`\npassed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
