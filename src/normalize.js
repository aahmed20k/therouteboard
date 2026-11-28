// Address normalization and classification.
//
// Why this exists: provider lists spell the same building many different ways.
// "3333 BURNET AVE", "3333 BURNET AVE ML 7015", "3333 BURNET AVE # MLC2010" and
// "3333 BURNET AVENUE GASTROENTEROLOGY & NUTRITION" are one address. This
// collapses them so a site is a place the rep can actually drive to, instead of
// a row in a spreadsheet.

const SUFFIX = {
  AVENUE: 'AVE', AVE: 'AVE', STREET: 'ST', ST: 'ST', ROAD: 'RD', RD: 'RD',
  DRIVE: 'DR', DR: 'DR', BOULEVARD: 'BLVD', BLVD: 'BLVD', PLAZA: 'PLZ', PLZ: 'PLZ',
  PARKWAY: 'PKWY', PKWY: 'PKWY', PKY: 'PKWY', LANE: 'LN', LN: 'LN',
  COURT: 'CT', CT: 'CT', PLACE: 'PL', PL: 'PL', HIGHWAY: 'HWY', HWY: 'HWY',
  TERRACE: 'TER', TER: 'TER', CIRCLE: 'CIR', CIR: 'CIR', SQUARE: 'SQ', SQ: 'SQ',
  TRAIL: 'TRL', TRL: 'TRL', PIKE: 'PIKE', WAY: 'WAY', LOOP: 'LOOP', RUN: 'RUN',
  PATH: 'PATH', EXPRESSWAY: 'EXPY', EXPY: 'EXPY', TURNPIKE: 'TPKE', TPKE: 'TPKE',
  CROSSING: 'XING', XING: 'XING', CENTER: 'CTR', CTR: 'CTR', POINT: 'PT', PT: 'PT',
  RIDGE: 'RDG',
  // Short forms that turn up in registry data and would otherwise split one
  // address into two practices. Found by a vendor-shaped import writing the
  // same street as "Importers Way" and "Importers Wy."
  WY: 'WAY', AV: 'AVE', STR: 'ST', RO: 'RD', DRV: 'DR', BL: 'BLVD', BV: 'BLVD',
  BLV: 'BLVD', PKWAY: 'PKWY', PARKWY: 'PKWY', LA: 'LN', CIRC: 'CIR', TRC: 'TER',
  TERR: 'TER', CRT: 'CT', HGWY: 'HWY', HIWAY: 'HWY', FREEWAY: 'FWY', FWY: 'FWY',
  EXTENSION: 'EXT', EXT: 'EXT', SQR: 'SQ', PLZA: 'PLZ', CONNECTOR: 'CONN',
};

const DIRS = {
  NORTH: 'N', SOUTH: 'S', EAST: 'E', WEST: 'W',
  NORTHEAST: 'NE', NORTHWEST: 'NW', SOUTHEAST: 'SE', SOUTHWEST: 'SW',
};

const HOUSE_NUM_RE = /^\d+[A-Z]?$/;

// A street address is realistically at most five tokens ("7423 S MASON
// MONTGOMERY RD"). Anything longer means a facility or department name got
// appended with no delimiter, e.g.
//   "3333 BURNET AVE CHILDREN'S HOSPITAL MEDICAL CENTER"
//   "3333 BURNET AVE EPIDERMOLYSIS BULLOSA CENTER"
// Taking the first suffix is wrong too, because plenty of real street names
// contain a suffix word mid-name: "GOVERNORS PLACE BLVD", "DRY RIDGE RD",
// "E COURT ST", "KENWOOD CROSSING WAY", "MEDICAL CENTER DR". So: collect every
// prefix that ends on a suffix word, then take the longest one that still looks
// like an address. That keeps the full street name and drops the facility tail.
const MAX_STREET_TOKENS = 5;

function pickStreet(s) {
  const tokens = s.split(' ');
  if (!tokens.length || !HOUSE_NUM_RE.test(tokens[0])) return s;

  // every prefix that ends on a street-suffix word, shortest first
  const cuts = [];
  for (let i = 1; i < tokens.length; i++) {
    if (Object.prototype.hasOwnProperty.call(SUFFIX, tokens[i])) cuts.push(i + 1);
  }
  if (!cuts.length) return s;

  const plausible = cuts.filter((n) => n <= MAX_STREET_TOKENS);
  const take = plausible.length ? plausible[plausible.length - 1] : cuts[0];
  return tokens.slice(0, take).join(' ');
}

// Tokens that mark the start of within-building detail (suite, floor, mail stop).
// Everything from here on describes a room, not a destination.
const UNIT_RE = new RegExp(
  '\\b(?:STE|SUITE|APT|APARTMENT|UNIT|BLDG|BUILDING|FL|FLOOR|RM|ROOM|DEPT|' +
  'MAIL\\s*LOCATION|MAIL\\s*STOP|MAIL\\s*CODE|ML|MLC|MC|LOC|PO\\s*BOX|BOX)\\b|#'
);

function normalizeAddress(raw) {
  let s = String(raw == null ? '' : raw).toUpperCase().trim();
  if (!s) return '';
  s = s.replace(/\./g, ' ').replace(/,/g, ' ').replace(/'/g, '');
  s = s.replace(/\s+/g, ' ').trim();

  const unit = UNIT_RE.exec(s);
  if (unit && unit.index > 0) s = s.slice(0, unit.index).trim();

  s = pickStreet(s);

  const parts = s.split(' ').map((p) => DIRS[p] || p);
  if (parts.length) parts[parts.length - 1] = SUFFIX[parts[parts.length - 1]] || parts[parts.length - 1];
  return parts.join(' ').trim();
}

function titleCase(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase())
    .replace(/\b(Llc|Inc|Pc|Pllc|Psc|Ltd|Uc|Va|Ohio|Mvhe|Ohc|Ths|Osh)\b/g, (x) => x.toUpperCase());
}

function cleanText(s) {
  if (s == null) return null;
  let t = String(s).replace(/[\r\n]+/g, ' ');
  // the source file has mojibake en-dashes that arrive as a bare "?"
  t = t.replace(/\s+\?\s+/g, ' - ');
  // Some exports append an organisation's NPI to its name: "EXAMPLE MEDICAL
  // CENTER [1999999999]". That is an identifier, not part of what the
  // place is called, and it would end up on the rep's screen.
  t = t.replace(/\s*\[\s*\d{6,12}\s*\]\s*$/, '');
  t = t.replace(/\s+/g, ' ').trim();
  // Where a prescriber has no medical group, some exports write the brackets with
  // nothing in them — a literal "[]", sixty times across the two books we
  // have. Stripped of the NPI it is still "[]", which is not a name, and it
  // reached the rep's screen as a practice called "[]" sitting third on the
  // list. Anything with no letter or digit in it is punctuation, not a value.
  if (!/[a-z0-9]/i.test(t)) return null;
  return t || null;
}

// --- who the referral currently goes to -------------------------------------
// Three different sales conversations, so the category drives both the priority
// score and the guidance the rep sees before walking in.

const NATIONAL_RIVALS = [
  'RIVAL ALPHA', 'RIVAL HOTEL', 'RIVAL BRAVO', 'RIVAL CHARLIE', 'RIVAL FOXTROT', 'RIVAL GOLF', 'RIVAL DELTA',
  'RIVAL INDIA', 'RIVAL ECHO', 'RIVAL JULIET', 'RIVAL KILO', 'RIVAL LIMA', 'RIVAL MIKE', 'RIVAL NOVEMBER',
  'INFUSION SERVICES', 'HOME INFUSION', 'ACME FIELD SERVICES',
];

const HOSPITAL_MARKERS = [
  'HOSPITAL', 'MEDICAL CENTER', 'HEALTH SYSTEM', 'REGIONAL MEDICAL', 'VAMC', 'CHILDREN\'S HOSPITAL',
];

function classifyOrg(org) {
  const o = String(org == null ? '' : org).toUpperCase().trim();
  if (!o) return 'unknown';
  if (NATIONAL_RIVALS.some((k) => o.includes(k))) return 'rival';
  if (HOSPITAL_MARKERS.some((k) => o.includes(k))) return 'hospital';
  return 'practice';
}

// --- is this prescriber plausibly an IG referral source? --------------------
// Internal and family medicine dominate the raw counts but rarely initiate IG.
// These are the specialties that do.
const IG_MARKERS = [
  'HEMATOL', 'ONCOL', 'NEUROL', 'RHEUMATOL', 'ALLERG', 'IMMUNOL',
  'INFECTIOUS', 'DERMATOL', 'NEUROMUSCULAR', 'CHILD NEUROLOGY',
];

function isIgRelevant(specialty, subspecialty) {
  const t = `${specialty || ''} ${subspecialty || ''}`.toUpperCase();
  return IG_MARKERS.some((k) => t.includes(k));
}

// --- which specialties plausibly prescribe each therapy line ----------------
// Kept here, not in the database, because the importer runs without one. The
// same list is seeded into the therapies table by migrations/004_defaults.sql; change both.
const THERAPY_MARKERS = {
  ig: IG_MARKERS,
  antiinf: ['RHEUMATOL', 'GASTRO', 'DERMATOL'],
  tpn: ['GASTRO', 'SURGERY', 'COLON', 'CRITICAL CARE', 'NUTRITION', 'ONCOL'],
  abx: ['INFECTIOUS', 'ORTHOP', 'SURGERY'],
  asthma: ['ALLERG', 'IMMUNOL', 'PULMON'],
  pulm: ['PULMON', 'CRITICAL CARE', 'SLEEP'],
  alpha1: ['PULMON', 'HEPATOL'],
  neuro: ['NEUROL', 'NEUROMUSCULAR', 'CHILD NEUROLOGY'],
};

/**
 * Is this provider really on this therapy line?
 *
 * Volume settles it: a row carrying claims or patients for a therapy is proof
 * the provider prescribes it, whatever their listed specialty says. Without
 * volume the sheet is only a contact list — the IG list, for instance, holds
 * every provider at each practice, most of whom never initiate IG — so fall
 * back to whether the specialty is one that prescribes that therapy.
 */
function therapyApplies(code, specialty, subspecialty, hasVolume) {
  if (hasVolume) return true;
  const markers = THERAPY_MARKERS[code];
  if (!markers) return true;          // a line we hold no opinion about
  const t = `${specialty || ''} ${subspecialty || ''}`.toUpperCase();
  return markers.some((k) => t.includes(k));
}

function tierFor(nIg) {
  if (nIg >= 5) return 'A';
  if (nIg >= 2) return 'B';
  return 'C';
}

const CADENCE = { A: 14, B: 30, C: 90 };

module.exports = {
  normalizeAddress, titleCase, cleanText, classifyOrg, isIgRelevant,
  tierFor, CADENCE, NATIONAL_RIVALS, HOSPITAL_MARKERS, IG_MARKERS,
  THERAPY_MARKERS, therapyApplies,
};
