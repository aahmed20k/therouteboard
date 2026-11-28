// The patient-detail guard, as a pure function.
//
// Two halves, and the second matters more. Catching a social security number
// is easy. Not catching a phone number, a visit date or an NPI is what
// decides whether anybody trusts the thing — a guard that cries wolf is a
// guard people learn to write around, and the workaround is always worse than
// what it replaced.

const g = require('../src/nophi');

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(58)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(58)} ${extra}`));

const caught = (text, rule) => {
  const hit = g.check(text);
  if (!hit) return bad(`should have caught: ${text}`);
  if (rule && hit.rule !== rule) return bad(`caught as ${hit.rule}, wanted ${rule}`, text);
  return ok(`caught (${hit.rule})`, JSON.stringify(text).slice(0, 52));
};
const clean = (text) => {
  const hit = g.check(text);
  return hit ? bad(`wrongly caught as ${hit.rule}`, JSON.stringify(text).slice(0, 56))
    : ok('let through', JSON.stringify(text).slice(0, 56));
};

console.log('=== a social security number ===');
{
  caught('Patient SSN 123-45-6789', 'ssn');
  caught('123-45-6789', 'ssn');
  caught('ssn:123-45-6789 on the fax', 'ssn');
}

console.log('\n=== a date of birth ===');
{
  caught('DOB 03/14/1961', 'dob');
  caught('dob: 1961-03-14', 'dob');
  caught('D.O.B. 3.14.61', 'dob');
  caught('date of birth 14 March 1961', 'dob');
  caught('born 03/14/1961', 'dob');
  caught('born on 3/14/61, needs IVIG', 'dob');
}

console.log('\n=== a record number ===');
{
  caught('MRN 4482910', 'mrn');
  caught('mrn: 4482910', 'mrn');
  caught('Pt MRN#4482910 attached', 'mrn');
}

console.log('\n=== and the things that belong here ===');
{
  // The practice's own number, in every shape anybody writes it.
  clean('Call them on (513) 555-0142');
  clean('513-555-0142 is the back line');
  clean('5135550142');
  clean('ext 4482910 rings the infusion suite');

  // Dates about the work, which is most of what this app records.
  clean('Visited 03/14/2026, Dana was in');
  clean('Back on 2026-03-14');
  clean('They see reps 9-11a on 3/14');
  clean('Booked for 14 March 2026');

  // A prescriber's NPI is ten digits and belongs in a note.
  clean('NPI 1245319599 is the one on the fax');
  clean('Two prescribers: 1245319599 and 1932102030');

  // Ordinary notes, which must never be stopped.
  clean('Front desk will not put me through. Mornings only.');
  clean('Asked for the in-network plan list — bring it next time.');
  clean('They have a patient for us, referral coming Thursday.');
  clean('Dr Alvarez moved to Thursdays from 3/14.');
  clean('Suite 200, 742 Evergreen Terrace');
  clean('Order 123-45 came through twice');     // not nine digits
  clean('');
  clean('   ');
}

console.log('\n=== how it reports ===');
{
  const hit = g.check('DOB 03/14/1961');
  hit && /no patient details/i.test(hit.message)
    ? ok('the message says the rule') : bad('message does not state the rule', hit && hit.message);
  hit && /date of birth/i.test(hit.message)
    ? ok('and which shape tripped it') : bad('message does not say what it saw');
  g.check(null) === null ? ok('nothing is not a problem') : bad('null tripped it');
  g.check(12345) === null ? ok('a number is not free text') : bad('a number tripped it');
}

console.log('\n=== across several boxes at once ===');
{
  const hit = g.first(['fine', 'also fine', 'MRN 4482910']);
  hit && hit.rule === 'mrn' ? ok('the first problem is found') : bad('missed it in a list');
  g.first(['fine', 42, null, 'also fine']) === null
    ? ok('and a clean set passes') : bad('clean set tripped');
  const inObj = g.inObject({ how_it_went: 'Well', went_poorly: 'Patient SSN 123-45-6789' });
  inObj && inObj.rule === 'ssn' ? ok('and inside a debrief') : bad('missed it in an object');
  g.inObject(null) === null ? ok('an empty debrief is fine') : bad('null object tripped');
}

console.log('\n=== a single field, passed as itself ===');
{
  // first() takes a list. Handed a string it used to walk it one character at
  // a time, find nothing in any of them, and answer null — a field that looks
  // checked and is not. The photo caption was shipped with exactly that bug.
  g.first('SSN 123-45-6789') ? ok('a string with an SSN in it is caught') : bad('a bare string was not checked');
  g.first('DOB 04/11/1974') ? ok('  and so is a date of birth') : bad('date of birth missed');
  g.first('MRN 889211') ? ok('  and a record number') : bad('record number missed');
  g.first('Entrance is round the back') === null ? ok('an ordinary line is still fine') : bad('a plain line tripped');
  g.first(['fine', 'SSN 123-45-6789']) ? ok('a list still works the way it always did') : bad('list form broke');
  g.first([]) === null ? ok('  and an empty list finds nothing') : bad('empty list tripped');
  g.first(null) === null ? ok('  as does nothing at all') : bad('null tripped');
}

console.log(`\npassed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
