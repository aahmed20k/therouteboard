// The cheat sheets: what to say at the door, per therapy line.
//
// Eight lines, one sheet each, edited on the Data screen and read on the
// rep's phone while they are standing in a waiting room. Two rules decide
// almost everything here.
//
// First: a sheet with a hole in it is worse than no sheet. The old talk
// track shipped with "[REFERRAL FAX]" in it and a rep read that out. So a
// sheet is shown to a rep only when it is ready, and ready means the four
// things offices actually ask — the fax and phone, what we need, how long a
// benefits check takes, and the form to leave behind — are filled in with
// no placeholder left in them. Anything short of that reads "Not written
// yet", by name, so the rep knows there is a gap rather than wondering
// whether they have missed a card.
//
// Second: which sheets a rep sees is the practice's business, not a
// setting. A neurology office gets the neurology sheet because its
// prescribers write neurology infusions, read off the same therapy_mix the
// routing score reads. That is the fix for "a pulmonary practice is told
// nothing we provide is prescribed here".

const db = require('./db');
const scoring = require('./scoring');

// The order sheets are shown and edited in. Not alphabetical: IG first
// because it is most of the business, then the rest of the infusion lines,
// then the respiratory pair. Pulmonology is its own line and not folded
// into the asthma biologic — different prescribers, different conversation.
const ORDER = ['ig', 'neuro', 'antiinf', 'abx', 'tpn', 'alpha1', 'asthma', 'pulm'];

// What has to be filled in before a rep is shown the sheet at all.
const REQUIRED = ['how_to_refer', 'what_we_need', 'benefits_check', 'form_url'];

const FIELD_LABEL = {
  lines_fit: 'Lines that fit here',
  how_to_refer: 'How to refer',
  what_we_need: 'What we need',
  benefits_check: 'Benefits check',
  form_url: 'Referral form',
  signed_order: 'Signed order',
  notes: 'Notes',
};

// Text somebody meant to come back to. The talk track had these in it and
// they reached a rep's screen; square brackets around shouting is how the
// templates are written, so that is what is looked for.
const PLACEHOLDER = /\[[A-Z0-9 _/-]{3,}\]/;

const isPlaceholder = (v) => PLACEHOLDER.test(String(v || ''));
const filled = (v) => String(v == null ? '' : v).trim() !== '' && !isPlaceholder(v);

/**
 * Which required fields are missing or still a placeholder.
 *
 * Returned as labels rather than column names, because this list is read by
 * a manager on the Data screen and "benefits_check" is not a thing anybody
 * says.
 */
function blanks(sheet) {
  return REQUIRED.filter((k) => !filled(sheet && sheet[k])).map((k) => FIELD_LABEL[k]);
}

const isReady = (sheet) => blanks(sheet).length === 0;

/** Every sheet, in reading order, each with what it is still missing. */
async function all() {
  const rows = await db.many('SELECT * FROM cheat_sheets');
  const byCode = new Map(rows.map((r) => [r.therapy, r]));
  const codes = ORDER.concat(rows.map((r) => r.therapy).filter((c) => !ORDER.includes(c)));
  const seen = new Set();
  const out = [];
  for (const code of codes) {
    if (seen.has(code)) continue;
    seen.add(code);
    const row = byCode.get(code);
    if (!row) continue;
    out.push({
      ...row,
      label: scoring.THERAPY_LABEL[code] || code,
      blanks: blanks(row),
      ready: isReady(row),
    });
  }
  return out;
}

/**
 * The sheets a rep should see at this practice, readiest first.
 *
 * The lead line comes first because it is why the rep is at this door; the
 * rest follow in the usual order. A line the practice does not prescribe is
 * not here at all — a cheat sheet for a therapy nobody in the building
 * writes is three cards of scrolling between the rep and the one that
 * matters.
 */
async function forSite(site, weights = {}) {
  const mix = (site && site.therapy_mix && typeof site.therapy_mix === 'object'
    && !Array.isArray(site.therapy_mix)) ? site.therapy_mix : {};
  const here = Object.entries(mix)
    .filter(([, m]) => m && Number(m.providers) > 0)
    .map(([code]) => code);
  if (!here.length) return [];

  const lead = scoring.therapyProfile(site, weights).lead;
  const sheets = (await all()).filter((s) => here.includes(s.therapy));
  sheets.sort((a, b) => {
    if (a.therapy === lead) return -1;
    if (b.therapy === lead) return 1;
    return ORDER.indexOf(a.therapy) - ORDER.indexOf(b.therapy);
  });
  // A sheet nobody has written is still named, so the rep can see that
  // neurology exists and nobody has filled it in — and tell somebody.
  return sheets.map((s) => (s.ready ? s : {
    therapy: s.therapy, label: s.label, ready: false, blanks: s.blanks,
  }));
}

/**
 * Write one sheet. Only the fields given are touched, so a manager fixing a
 * fax number does not blank the rest of the card by not sending it.
 */
async function save(therapy, patch, userId) {
  const cols = Object.keys(FIELD_LABEL).filter((k) => patch[k] !== undefined);
  if (!cols.length) return null;
  const sets = cols.map((c, i) => `${c} = $${i + 3}`).join(', ');
  const vals = cols.map((c) => {
    const v = patch[c];
    return v == null || String(v).trim() === '' ? null : String(v).trim();
  });
  const { rows } = await db.query(
    `INSERT INTO cheat_sheets (therapy, updated_by, ${cols.join(', ')})
     VALUES ($1, $2, ${cols.map((_, i) => `$${i + 3}`).join(', ')})
     ON CONFLICT (therapy) DO UPDATE
        SET ${sets}, updated_by = $2, updated_at = now()
     RETURNING *`,
    [therapy, userId || null, ...vals],
  );
  const row = rows[0];
  return { ...row, label: scoring.THERAPY_LABEL[therapy] || therapy,
    blanks: blanks(row), ready: isReady(row) };
}

module.exports = {
  all, forSite, save, blanks, isReady, isPlaceholder,
  ORDER, REQUIRED, FIELD_LABEL,
};
