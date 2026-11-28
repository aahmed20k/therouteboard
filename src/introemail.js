// The first email to a practice, assembled rather than written each time.
//
// This is the talk track's sibling. The talk track is what a rep says standing
// at a desk; this is what gets sent to a practice nobody has been to yet, or
// to the coordinator whose card came back from a visit. Same shape, same
// voice, same rule: the wording is a setting somebody can edit without a
// deploy, and the parts nobody has confirmed yet say PLACEHOLDER rather than
// inventing a number.
//
// Nothing here writes prose. There is no model in this app and no key for one.
// What it does is fill in blanks from what the app already knows about a
// practice — its name, its city, the lines its prescribers are actually on,
// who currently gets their business — and pick the one paragraph that matches
// the therapy they prescribe most. That is the part that would otherwise be
// retyped forty times with a mistake in the eleventh.
//
// Pure: no database, no clock. The caller passes the practice and the
// templates in.

const scoring = require('./scoring');
const lines = require('./lines');

// What a blank may be filled from. Kept small on purpose: every one of these
// has to be something the app genuinely knows, or the email quietly states
// something untrue about somebody's own business.
const FIELDS = {
  office: 'Their name',
  city: 'Their city',
  contact: 'Who to address it to, when a name is known',
  specialty: 'What they do, as the contact list has it',
  therapies: 'The product lines their contacts are on',
  lead_therapy: 'The single line that matters most there',
  holder: 'Who currently gets their business',
  company: 'Our own name',
  address: 'Our address',
  phone: 'Our phone number',
  sender: "The sender's name",
  sender_role: "The sender's role",
};

const SALUTATION = (contact) => (contact ? `Dear ${contact},` : 'Hello,');

/**
 * The wording, out of the box.
 *
 * Deliberately short. A first email that runs past a screen is one a
 * coordinator closes. Every PLACEHOLDER is a thing only the pharmacy can
 * answer, and the screen refuses to copy an email that still has one in it.
 */
const DEFAULTS = {
  subject: 'An introduction — {company}, here in {city}',
  blocks: [
    {
      id: 'open',
      title: 'Open',
      body: '{salutation}\n\nI am {sender} with {company}, at {address}. We work with '
        + '{specialty} offices around {city}, and I wanted to introduce us in case we can '
        + 'be useful.',
    },
    {
      id: 'different',
      title: 'Why us rather than who they use now',
      body: 'PLACEHOLDER — one or two sentences on what you do better than the '
        + 'alternatives. Lead with one thing, not five.',
    },
    {
      id: 'therapy',
      title: 'Their line',
      // Replaced by the matching block below when there is one.
      body: 'We cover {therapies}.',
    },
    {
      id: 'process',
      title: 'How to work with us',
      body: 'Getting started takes PLACEHOLDER — say how they send something to you and '
        + 'what you need with it. Do not put a turnaround time here until it is confirmed.',
    },
    {
      id: 'ask',
      title: 'The ask',
      body: 'Could we be considered next time? If it is easier, I can call in for five '
        + 'minutes rather than take up your time — tell me a day that suits.'
        + '\n\n{sender}\n{sender_role}, {company}\n{phone}',
    },
  ],
  // One paragraph per product line, swapped into the "therapy" block above,
  // keyed by the line's code. "other" is the fallback for any line without
  // its own paragraph, including lines added later.
  therapy_blocks: {
    other: 'We cover {lead_therapy} — PLACEHOLDER — name the products you want mentioned.',
  },
};

/** The lines a practice's prescribers are actually on, in plain words. */
function therapyNames(site, weights) {
  const mix = (site && site.therapy_mix) || {};
  const codes = Object.keys(mix)
    .filter((c) => Number((mix[c] || {}).providers || 0) > 0);
  const names = codes.map((c) => lines.label(c));
  if (!names.length) return { names: [], lead: null, text: 'what we offer' };
  const lead = scoring.leadTherapy(site, weights || {});
  const text = names.length === 1 ? names[0]
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return { names, lead, text };
}

/** Everything a blank can be filled from, for one practice. */
function valuesFor({ site, base, sender, weights }) {
  const t = therapyNames(site, weights);
  const s = site || {};
  const b = base || {};
  const who = sender || {};
  // A specialty is stored as {name, n} — how many of their prescribers are in
  // it — rather than as a bare string, so the biggest one is the one worth
  // naming. Read as a string it comes out as "[object Object]", which is the
  // sort of thing that goes out in an email to a practice.
  const specialties = (Array.isArray(s.specialties) ? s.specialties : [])
    .map((x) => (x && typeof x === 'object' ? { name: x.name, n: Number(x.n) || 0 } : { name: x, n: 0 }))
    .filter((x) => x.name)
    .sort((a, b) => b.n - a.n);
  const out = {
    office: s.name || 'your office',
    city: s.city || (b.city || 'the area'),
    contact: s.referral_contact || '',
    specialty: specialties.length ? String(specialties[0].name).toLowerCase() : 'specialty',
    therapies: t.text,
    lead_therapy: t.lead ? lines.label(t.lead.code) : t.text,
    holder: s.dom_category && s.dom_category !== 'unknown' ? String(s.dom_category) : '',
    company: b.name || 'our company',
    address: b.addr ? [b.addr, b.city].filter(Boolean).join(', ') : '',
    phone: b.phone || 'PLACEHOLDER — the number to ring',
    sender: who.name || '',
    sender_role: who.role || '',
    salutation: SALUTATION(s.referral_contact || ''),
  };
  // Older templates used these names for the same two blanks.
  out.practice = out.office;
  out.pharmacy = out.company;
  return out;
}

const BLANK = /\{([a-z_]+)\}/g;

/** Replace {blanks}. An unknown one is left alone rather than blanked out. */
function fill(text, values) {
  return String(text == null ? '' : text)
    .replace(BLANK, (whole, key) => (key in values ? values[key] : whole));
}

/**
 * Build the email for one practice.
 *
 * Returns the subject, the body, and the list of things still unanswered —
 * which is the part that decides whether it is fit to send.
 */
function build({ site, base, sender, weights, template }) {
  const tpl = template && Array.isArray(template.blocks) ? template : DEFAULTS;
  const values = valuesFor({ site, base, sender, weights });
  const t = therapyNames(site, weights);

  const parts = [];
  for (const block of tpl.blocks) {
    if (!block || block.off) continue;
    let body = block.body;
    // The therapy paragraph is the one that changes per practice: use the
    // wording for the line they prescribe most, and fall back to the general
    // one where we do not know.
    if (block.id === 'therapy') {
      const blocks = tpl.therapy_blocks || DEFAULTS.therapy_blocks;
      const code = t.lead && t.lead.code;
      body = (code && blocks[code]) || blocks.other || body;
    }
    const text = fill(body, values).trim();
    if (text) parts.push(text);
  }

  const body = parts.join('\n\n');
  const subject = fill(tpl.subject || DEFAULTS.subject, values).trim();

  // Two different kinds of gap, and they are not equally serious. A
  // PLACEHOLDER is an answer the pharmacy has not given yet and must before
  // this goes to anybody. An empty blank is something the app did not know
  // about this practice, which is usually fine — there is often no contact
  // name yet.
  const placeholders = [];
  const re = /PLACEHOLDER[^.\n]*/g;
  let m = re.exec(body);
  while (m) { placeholders.push(m[0].trim()); m = re.exec(body); }
  const empty = Object.keys(FIELDS).filter((k) => !String(values[k] || '').trim());

  return {
    subject,
    body,
    placeholders,
    missing: empty,
    ready: placeholders.length === 0,
    therapy: t.lead ? t.lead.code : null,
  };
}

module.exports = { DEFAULTS, FIELDS, build, fill, valuesFor, therapyNames };
