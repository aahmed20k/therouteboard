// Correcting the list by hand.
//
// Everything on a practice came out of a claims workbook, and a workbook is a
// snapshot of what somebody billed, not a description of a place. So it is
// wrong in predictable ways: the name is the billing entity rather than the
// one on the door, the suite number is missing, the phone number reaches a
// line that was disconnected, a prescriber who left in 2024 is still listed.
// A rep who drives there knows all of this within thirty seconds and had
// nowhere to put it.
//
// Three rules hold this together, and they are the reason this is a module
// rather than a few extra keys in an existing handler.
//
// 1. A hand edit outranks the spreadsheet, permanently. The alternative —
//    edits that quietly revert on the next import — is worse than no editing
//    at all, because somebody fixes a name, sees it fixed, and finds it wrong
//    again a month later with no explanation. `edited_fields` on the row
//    names the columns a person owns now.
//
// 2. Every change is recorded with its before and after. Five people read
//    these names. One of them renaming a practice invisibly is how an
//    afternoon goes.
//
// 3. Nothing is destroyed. Removing a provider deactivates the row, because
//    referrals point at providers and a referral that lost its prescriber is
//    a worse problem than a prescriber nobody visits.

const nophi = require('./nophi');
const { words: W } = require('./terms');

class BadInput extends Error {
  constructor(message) { super(message); this.status = 400; }
}
const bad = (m) => new BadInput(m);

/** Trim, collapse runs of whitespace, cap the length, empty becomes null. */
function text(v, max) {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, max);
}

// Fields a person may correct on a practice, each with how to read the value
// off the request. Keyed by column name because that is what goes into
// `edited_fields` and what the importer checks against.
//
// `owns` says whether correcting this field hands it to the person for good.
// Tier, cadence and the visit window are settings rather than facts about the
// world — the file has an opinion about tier and the manager's is better, and
// that has been true since before this module existed. The name, the address
// and the phone number are facts the file is simply wrong about, so a
// correction has to survive the next file that is wrong in the same way.
const SITE_FIELDS = {
  name:        { owns: true,  read: (v) => { const s = text(v, 120); if (!s) throw bad(`${W().A_office} needs a name.`); return s; } },
  phone:       { owns: true,  read: (v) => text(v, 40) },
  addr:        { owns: true,  read: (v) => { const s = text(v, 160); if (!s) throw bad(`${W().A_office} needs a street address.`); return s; } },
  city:        { owns: true,  read: (v) => text(v, 80) },
  // Both of these check the whole value before trimming it to length, or
  // "ohi" slices down to a perfectly valid "oh" and a typo is stored as a
  // different state.
  state:       { owns: true,  read: (v) => {
    const s = text(v, 40);
    if (s && !/^[A-Za-z]{2}$/.test(s)) throw bad('State is two letters, like OH.');
    return s ? s.toUpperCase() : null;
  } },
  zip:         { owns: true,  read: (v) => {
    const s = text(v, 40);
    if (s && !/^\d{5}(-\d{4})?$/.test(s)) throw bad('A ZIP is five digits.');
    return s ? s.slice(0, 5) : null;
  } },
  tier:        { owns: false, read: (v) => {
    const s = String(v || '').trim().toUpperCase();
    if (!['A', 'B', 'C'].includes(s)) throw bad('Tier must be A, B or C.');
    return s;
  } },
  cadence_days: { owns: false, read: (v) => Math.max(7, Math.min(365, Number(v) || 90)) },
  best_window: { owns: false, read: (v) => text(v, 80) },
  notes:       { owns: false, read: (v) => text(v, 1000) },
  active:      { owns: false, read: (v) => !!v },
  name_verified: { owns: false, read: (v) => !!v },
  lat:         { owns: true,  read: (v) => coord(v, 'Latitude', 90) },
  lng:         { owns: true,  read: (v) => coord(v, 'Longitude', 180) },
};

function coord(v, label, limit) {
  if (v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw bad(`${label} must be a number.`);
  if (Math.abs(n) > limit) throw bad(`${label} is out of range.`);
  return n;
}

// What a person may correct about a prescriber. Deliberately short: the
// claims figures, the therapy lines and the "sends to" share are derived from
// the file and a hand edit to any of them would be a guess dressed up as
// data. Who the person is and whether they still work there is what somebody
// standing in the office actually knows.
const PROVIDER_FIELDS = {
  name:         { read: (v) => { const s = text(v, 120); if (!s) throw bad(`${W().A_contact} needs a name.`); return s; } },
  credential:   { read: (v) => text(v, 40) },
  specialty:    { read: (v) => text(v, 80) },
  subspecialty: { read: (v) => text(v, 80) },
};

const CONTACT_FIELDS = {
  name:  { read: (v) => { const s = text(v, 120); if (!s) throw bad('A contact needs a name.'); return s; } },
  role:  { read: (v) => text(v, 60) },
  phone: { read: (v) => text(v, 40) },
  email: { read: (v) => text(v, 120) },
  notes: { read: (v) => text(v, 500) },
  // Who routes infusion referrals for the whole building. Thirteen of the 239
  // practices hold 187 of the 558 prescribers, and nobody reaches twenty-nine
  // hospital physicians by ringing the switchboard twenty-nine times — the
  // job at those places is to find the one person every referral goes
  // through. This marks them, so the next caller does not start again.
  routes_referrals: { read: (v) => v === true || v === 'true' || v === 1 || v === '1' },
};

/**
 * Read a request body against one of the field tables above.
 * Returns only the keys the body actually carried, so a form that posts every
 * field does not record eight edits when one box changed.
 */
function readFields(table, body) {
  const b = body || {};
  const out = {};
  for (const [key, def] of Object.entries(table)) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) continue;
    out[key] = def.read(b[key]);
  }
  if (!Object.keys(out).length) throw bad('Nothing to change.');
  // The free-text boxes go past the patient-details guard, same as a referral
  // note or a message. A practice name is not where a date of birth belongs,
  // but neither is a visit note, and that is exactly where one was found.
  const hit = nophi.inObject(out);
  if (hit) { const e = bad(hit.message); e.no_patient_details = true; throw e; }
  return out;
}

/** Same string either way, counting null and '' as the same absence. */
const same = (a, b) => String(a == null ? '' : a) === String(b == null ? '' : b);

/**
 * Drop the fields whose value is already what was asked for. A form posts
 * what is in its boxes, not what the person touched, so without this every
 * save writes a row per field into the edit log and claims ownership of
 * fields nobody meant to take over.
 */
function changedOnly(fields, prior) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!same(prior[k], v)) out[k] = v;
  }
  return out;
}

/**
 * Write the before/after rows. Takes a client because every caller is already
 * inside a transaction — the row and its log entries have to land together or
 * the log is fiction.
 */
async function record(client, { subject, siteId = null, providerId = null, userId, fields, prior }) {
  for (const [field, value] of Object.entries(fields)) {
    await client.query(
      `INSERT INTO data_edits (site_id, provider_id, subject, field, old_value, new_value, edited_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [siteId, providerId, subject, field,
       prior[field] == null ? null : String(prior[field]),
       value == null ? null : String(value),
       userId]
    );
  }
}

/** The columns from this change that the person now owns, for edited_fields. */
const ownedBy = (fields) =>
  Object.keys(fields).filter((k) => SITE_FIELDS[k] && SITE_FIELDS[k].owns);

/**
 * `SET a = $2, b = $3` plus the parameter list, with the row id as $1.
 * Shared because three handlers build the same shape and one of them getting
 * the numbering wrong is a silent cross-field write.
 */
function assignments(fields, id) {
  const vals = [id];
  const sets = [];
  for (const [k, v] of Object.entries(fields)) {
    vals.push(v);
    sets.push(`${k} = $${vals.length}`);
  }
  return { sets, vals };
}

module.exports = {
  BadInput, bad, text,
  SITE_FIELDS, PROVIDER_FIELDS, CONTACT_FIELDS,
  readFields, changedOnly, record, ownedBy, assignments, same,
};
