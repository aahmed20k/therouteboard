// The words the app uses for what it tracks.
//
// One business visits practices and talks to prescribers about referrals;
// another visits stores and talks to buyers about orders. The screens and the
// server's messages read these instead of naming either. A manager edits them
// under Manage; these defaults are deliberately plain.
//
// Pure: a value held in memory, set from the settings row at boot and on every
// save. No database here, so pure modules may read it.

const DEFAULTS = {
  office: { one: 'office', many: 'offices' },
  contact: { one: 'contact', many: 'contacts' },
  referral: { one: 'referral', many: 'referrals' },
  product: { one: 'product line', many: 'product lines' },
};
const KEYS = Object.keys(DEFAULTS);

let current = clone(DEFAULTS);

function clone(o) { return JSON.parse(JSON.stringify(o)); }

const tidy = (s, max = 40) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Check a label set. Returns { value } or { error }. Missing keys fall back to
 * the defaults so a partial save cannot blank a word the screens rely on.
 */
function check(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const k of KEYS) {
    const v = src[k] && typeof src[k] === 'object' ? src[k] : {};
    const one = tidy(v.one) || DEFAULTS[k].one;
    const many = tidy(v.many) || (v.one ? `${one}s` : DEFAULTS[k].many);
    if (/[<>{}$`]/.test(one + many)) {
      return { error: `"${one} / ${many}" has a character that cannot go in a label.` };
    }
    out[k] = { one, many };
  }
  return { value: out };
}

function set(labels) {
  const r = check(labels);
  current = r.value || clone(DEFAULTS);
  return current;
}

const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/**
 * The words, ready to drop into a sentence:
 *   office, offices, Office, Offices, contact, contacts, … product, products.
 */
function words() {
  const w = {};
  for (const k of KEYS) {
    const { one, many } = current[k];
    w[k] = one;
    w[`${k}s`] = many;
    w[cap(k)] = cap(one);
    w[`${cap(k)}s`] = cap(many);
    // With its article: "an office", "a contact".
    const art = /^[aeiou]/i.test(one) ? 'an' : 'a';
    w[`a_${k}`] = `${art} ${one}`;
    w[`A_${k}`] = `${cap(art)} ${one}`;
  }
  return w;
}

/** "1 office", "3 offices". */
function count(n, key) {
  const c = current[key] || { one: key, many: `${key}s` };
  return `${n} ${Number(n) === 1 ? c.one : c.many}`;
}

module.exports = { DEFAULTS, KEYS, check, set, get: () => current, words, count };
