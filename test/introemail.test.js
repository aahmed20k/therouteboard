// The first email to a practice. Pure: no database, no clock, no server.
//
// What this has to get right is narrow but easy to get wrong. The app does not
// write prose — there is no model in it — so the whole value is in filling
// blanks correctly from what is known about a practice and saying nothing
// where it does not know. The two failures that matter are an email that
// states something untrue about somebody's own business, and one that goes
// out with an answer nobody has given yet still in it.

const email = require('../src/introemail');

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(58)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(58)} ${extra}`));
const yes = (l, cond, extra = '') => (cond ? ok(l, extra) : bad(l, extra));
const eq = (l, got, want) =>
  (String(got) === String(want) ? ok(l, got) : bad(l, `got ${got} want ${want}`));

const BASE = {
  name: 'Acme Field Services',
  addr: '100 Example Way',
  city: 'Fairfield',
  phone: '(513) 555-0100',
};
const SENDER = { name: 'Sam Sender', role: 'account rep' };

const site = (over = {}) => ({
  id: 1,
  name: 'Sample Center for Neurological Disorders',
  city: 'Beavercreek',
  specialties: [{ name: 'Neurology', n: 6 }, { name: 'Internal Medicine', n: 1 }],
  therapy_mix: { ig: { providers: 4 } },
  ...over,
});

const make = (over, opts = {}) => email.build({
  site: site(over), base: BASE, sender: SENDER, weights: {}, ...opts,
});

console.log('=== what it knows about the practice goes in ===');
{
  const r = make({ referral_contact: 'Dana Reyes' });
  yes('it is addressed to the named contact', r.body.startsWith('Dear Dana Reyes,'),
    r.body.split('\n')[0]);
  yes('the practice\'s city is in the subject', r.subject.includes('Beavercreek'), r.subject);
  yes('our own name is in it', r.body.includes('Acme Field Services'));
  yes('and our address', r.body.includes('100 Example Way'));
  yes('it is signed by whoever is sending it', r.body.includes('Sam Sender'));
  yes('  with their role and our number',
    r.body.includes('account rep') && r.body.includes('(513) 555-0100'));

  // The specialty is stored as {name, n} — how many prescribers are in it —
  // and read as a plain string it comes out as "[object Object]". Which would
  // then go out in an email to a practice.
  yes('their specialty reads as words, not as an object',
    /neurology practices/.test(r.body) && !/object/i.test(r.body),
    (r.body.match(/with [^,]+ practices/) || [])[0]);
  const many = make({
    specialties: [{ name: 'Internal Medicine', n: 1 }, { name: 'Rheumatology', n: 9 }],
  });
  yes('  and it is the one most of their prescribers are in',
    /rheumatology practices/.test(many.body));
}

console.log('\n=== no contact name yet ===');
{
  const r = make({ referral_contact: null });
  yes('it opens with a plain hello rather than "Dear ,"',
    r.body.startsWith('Hello,'), r.body.split('\n')[0]);
  yes('and no empty blank is left behind', !/\{\w+\}/.test(r.body));
  yes('the missing contact is reported', r.missing.includes('contact'));
}

console.log('\n=== the paragraph matches the line they prescribe ===');
{
  const ig = make({ therapy_mix: { ig: { providers: 4 } } });
  eq('an IG practice is picked as IG', ig.therapy, 'ig');
  yes('  and is told about immunoglobulin', /immunoglobulin/i.test(ig.body));

  const tpn = make({ therapy_mix: { tpn: { providers: 3 } } });
  eq('a nutrition practice reads as TPN', tpn.therapy, 'tpn');
  yes('  and is told about TPN, not immunoglobulin',
    /TPN/.test(tpn.body) && !/immunoglobulin/i.test(tpn.body));

  const neuro = make({ therapy_mix: { neuro: { providers: 2 } } });
  eq('a neurology practice reads as neurology', neuro.therapy, 'neuro');
  yes('  and gets its own paragraph', /neurology infusions/i.test(neuro.body));

  // Every line the app knows about should have wording of its own, or a
  // practice quietly gets the generic paragraph and nobody notices.
  const codes = Object.keys(require('../src/scoring').THERAPY_LABEL);
  const missing = codes.filter((c) => !email.DEFAULTS.therapy_blocks[c]);
  eq('every line the app knows has wording of its own', missing.join(',') || 'none', 'none');

  const none = make({ therapy_mix: {} });
  yes('a practice on no known line still gets an email', none.body.length > 200);
  eq('  with no line claimed', none.therapy, 'null');
}

console.log('\n=== it will not pretend to know things ===');
{
  const r = make({});
  yes('the draft is marked not ready while anything is unanswered', !r.ready);
  yes('  and every unanswered thing is listed', r.placeholders.length >= 2,
    `${r.placeholders.length} of them`);
  yes('  each one saying what has to be confirmed',
    r.placeholders.every((p) => /confirm|do not put/i.test(p)));

  // With the wording filled in, it is ready and says so.
  const answered = {
    subject: 'Infusion referrals — {pharmacy}',
    blocks: [
      { id: 'open', body: '{salutation}\n\nI am {sender} with {pharmacy}.' },
      { id: 'therapy', body: 'We take {therapies}.' },
      { id: 'ask', body: 'Fax referrals to 513-780-5881.\n\n{sender}' },
    ],
    therapy_blocks: { ig: 'We do a lot of IG, and the benefits work with it.' },
  };
  const good = make({ referral_contact: 'Dana' }, { template: answered });
  yes('wording with nothing outstanding is ready to send', good.ready);
  eq('  and reports no gaps', good.placeholders.length, 0);
  yes('  and still fills the blanks', good.body.includes('Dear Dana,')
    && good.body.includes('Acme Field Services'));
}

console.log('\n=== filling blanks ===');
{
  const v = email.valuesFor({ site: site(), base: BASE, sender: SENDER, weights: {} });
  eq('a known blank is replaced', email.fill('at {address}', v).slice(0, 30),
    'at 100 Example Way, Fairfield'.slice(0, 30));
  // Left alone rather than blanked: a stray {thing} in the wording is a typo
  // somebody can see and fix, where an empty gap is invisible.
  eq('an unknown blank is left visible', email.fill('Hello {nonsense}', v), 'Hello {nonsense}');
  eq('nothing at all is not a crash', email.fill(null, v), '');
  eq('text with no blanks is untouched', email.fill('Plain words', v), 'Plain words');
}

console.log('\n=== a section can be turned off ===');
{
  const tpl = {
    subject: 'x',
    blocks: [
      { id: 'open', body: 'Kept.' },
      { id: 'different', body: 'Dropped.', off: true },
    ],
    therapy_blocks: {},
  };
  const r = make({}, { template: tpl });
  yes('the kept section is in', r.body.includes('Kept.'));
  yes('and the one turned off is not', !r.body.includes('Dropped.'));
}

console.log('\n=== the awkward shapes ===');
{
  const empty = email.build({ site: null, base: null, sender: null, weights: null });
  yes('no practice at all still produces something', empty.body.length > 0);
  yes('  with no blanks left showing', !/\{\w+\}/.test(empty.body));
  const odd = make({ specialties: null, therapy_mix: null, name: null });
  yes('missing fields do not break it', odd.body.length > 0);
  yes('  and nothing reads as undefined', !/undefined|\[object/i.test(odd.body));
}

console.log('\n────────────────────────────────');
console.log(`passed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
