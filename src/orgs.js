// Who an organisation is, by name: a competitor, a hospital, or us.
//
// The lists are per account — a manager edits them under Manage — and both the
// importer's category (normalize.classifyOrg) and the score's holder grade
// (scoring.holderClass) read them from here. The defaults match the sample
// data and name nobody real.
//
// Pure: lists held in memory, set at boot and on every save.

const DEFAULTS = {
  names: ['Rival Alpha', 'Rival Bravo', 'Rival Charlie', 'Rival Delta', 'Rival Echo',
    'Rival Foxtrot', 'Rival Golf', 'Rival Hotel', 'Rival India', 'Rival Juliet',
    'Rival Kilo', 'Rival Lima', 'Rival Mike', 'Rival November', 'Rival Oscar'],
  // Any organisation whose name contains one of these is treated as a
  // competitor even when it is not on the list by name.
  words: ['INFUSION', 'PHARMAC', 'HOME CARE', 'HOMECARE', 'SPECIALTY RX'],
  // And these mark a hospital or health system.
  hospital_words: ['HOSPITAL', 'MEDICAL CENTER', 'HEALTH SYSTEM', 'REGIONAL MEDICAL',
    "CHILDREN'S", 'CHILDRENS', 'VAMC', 'CLINIC FOUNDATION'],
};

// Upper case, punctuation to spaces, single spaced. Applied to both sides of
// every comparison so "Rival Golf, Inc." finds "RIVAL GOLF".
const flat = (s) => String(s == null ? '' : s)
  .toUpperCase().replace(/\[[0-9]+\]/g, '')
  .replace(/'/g, '').replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

let lists = null;
let ours = [];

function compile(src) {
  const pick = (k) => (Array.isArray(src && src[k]) ? src[k] : DEFAULTS[k])
    .map(flat).filter((w) => w.length >= 2);
  return { names: pick('names'), words: pick('words'), hospital: pick('hospital_words') };
}

const tidyList = (v, max) => (Array.isArray(v) ? v : String(v || '').split(/\n|,/))
  .map((s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 80))
  .filter(Boolean).slice(0, max);

/** Check an edit from the screen. Returns { value } or { error }. */
function check(input) {
  const b = input && typeof input === 'object' ? input : {};
  const value = {
    names: tidyList(b.names, 300),
    words: tidyList(b.words, 50),
    hospital_words: tidyList(b.hospital_words, 50),
  };
  const short = [...value.words, ...value.hospital_words].find((w) => flat(w).length < 3);
  if (short) return { error: `"${short}" is too short to match on — it would catch almost every name.` };
  return { value };
}

function set(src) { lists = compile(src); return lists; }

/** Our own names (the company name and its short form), so we are never a target. */
function setOurs(base) {
  ours = [base && base.name, base && base.short].map(flat).filter((w) => w.length >= 3);
}

function current() { return lists || (lists = compile(DEFAULTS)); }

const hasWord = (o, w) => (` ${o} `).includes(` ${w} `) || o.includes(w);

function isOurs(org) {
  const o = flat(org);
  return !!o && ours.some((w) => o.includes(w));
}
function isCompetitor(org) {
  const o = flat(org);
  if (!o) return false;
  const l = current();
  return l.names.some((n) => o.includes(n)) || l.words.some((w) => hasWord(o, w));
}
function isHospital(org) {
  const o = flat(org);
  return !!o && current().hospital.some((w) => hasWord(o, w));
}

setOurs({ name: 'Acme Field Services', short: 'Acme' });

module.exports = { DEFAULTS, flat, check, set, setOurs, isOurs, isCompetitor, isHospital, current };
