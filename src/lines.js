// The company's product lines, as a registry the pure modules can read.
//
// The rows live in the therapies table (the name is historical) and a manager
// edits them under Manage. This holds the current set in memory so that the
// importer, the score and the cheat sheets can ask "what is this line called"
// or "which line does this column mean" without a database. The defaults are
// the sample company's lines, the same rows migrations/005 writes, so a
// script or a unit test with no database still gets a working set.
//
// Pure: set at boot and after every edit.

const DEFAULTS = [
  { code: 'ig', name: 'Immunology', label: 'immunology', abbr: 'immuno',
    aliases: ['immunoglobulin', 'ivig', 'scig', 'immuneglobulin'],
    markers: ['HEMATOL', 'ONCOL', 'NEUROL', 'RHEUMATOL', 'ALLERG', 'IMMUNOL',
      'INFECTIOUS', 'DERMATOL', 'NEUROMUSCULAR', 'CHILD NEUROLOGY'] },
  { code: 'antiinf', name: 'Anti-inflammatory', label: 'anti-inflammatory', abbr: 'anti-inf',
    aliases: ['antiinflammatory', 'antiinflam', 'inflammatory'],
    markers: ['RHEUMATOL', 'GASTRO', 'DERMATOL'] },
  { code: 'tpn', name: 'Nutrition', label: 'nutrition', abbr: 'nutrition',
    aliases: ['parenteralnutrition', 'nutrition', 'enteral'],
    markers: ['GASTRO', 'SURGERY', 'COLON', 'CRITICAL CARE', 'NUTRITION', 'ONCOL'] },
  { code: 'abx', name: 'Anti-infectives', label: 'anti-infective', abbr: 'anti-infect',
    aliases: ['antiinfective', 'antiinfectives', 'antiinfect', 'antimicrobial', 'antifungal',
      'antibiotics', 'antibiotic', 'opat', 'infectiousdisease'],
    markers: ['INFECTIOUS', 'ORTHOP', 'SURGERY'] },
  { code: 'asthma', name: 'Asthma and allergy', label: 'asthma and allergy', abbr: 'asthma',
    aliases: ['asthma', 'allergy'], markers: ['ALLERG', 'IMMUNOL', 'PULMON'] },
  { code: 'pulm', name: 'Pulmonology', label: 'pulmonology', abbr: 'pulm',
    aliases: ['pulmonology', 'pulmonary'], markers: ['PULMON', 'CRITICAL CARE', 'SLEEP'] },
  { code: 'alpha1', name: 'Alpha-1', label: 'Alpha-1', abbr: 'Alpha-1',
    aliases: ['alphaone', 'alpha1', 'alpha'], markers: ['PULMON', 'HEPATOL'] },
  { code: 'neuro', name: 'Neurology', label: 'neurology', abbr: 'neuro',
    aliases: ['neurology'], markers: ['NEUROL', 'NEUROMUSCULAR', 'CHILD NEUROLOGY'] },
].map((l, i) => ({ active: true, products: [], sort_order: (i + 1) * 10, ...l }));

const slug = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');

let rows = DEFAULTS;
let patterns = null;

function normalise(r) {
  const arr = (v) => (Array.isArray(v) ? v : []).map((x) => String(x)).filter(Boolean);
  const name = String(r.name || r.code);
  return {
    code: String(r.code),
    name,
    label: String(r.label || name.toLowerCase()),
    abbr: String(r.abbr || r.label || name).slice(0, 16),
    aliases: arr(r.aliases),
    markers: arr(r.markers).map((m) => m.toUpperCase()),
    products: arr(r.products),
    active: r.active !== false,
    sort_order: Number(r.sort_order) || 0,
    weight: r.weight == null ? 1 : Number(r.weight),
  };
}

/** Replace the set (rows from the therapies table). Inactive lines are kept. */
function set(list) {
  rows = (Array.isArray(list) && list.length ? list : DEFAULTS).map(normalise)
    .sort((a, b) => a.sort_order - b.sort_order || a.code.localeCompare(b.code));
  patterns = null;
  return rows;
}

const all = () => rows;
const active = () => rows.filter((r) => r.active);
const find = (code) => rows.find((r) => r.code === code) || null;
const codes = () => rows.map((r) => r.code);

/** The line everything else is measured against: the first active one. */
function primary() { const a = active(); return a.length ? a[0].code : null; }

const name = (code) => (find(code) || {}).name || code;
const label = (code) => (find(code) || {}).label || code;
const abbr = (code) => (find(code) || {}).abbr || code;
const markers = (code) => (find(code) || { markers: null }).markers;

/**
 * Which line a piece of text names — a sheet name, a "Code Set" cell, a
 * product column. Every alias, the name and the code are tried, longest
 * first, so "antiinfectives" is matched before the shorter "antiinf".
 */
function fromText(text) {
  const s = slug(text);
  if (!s) return null;
  if (!patterns) {
    const p = [];
    for (const r of rows) {
      for (const a of [...r.aliases, r.name, r.code]) {
        const k = slug(a);
        if (k.length >= 2) p.push([k, r.code]);
      }
    }
    patterns = p.sort((a, b) => b[0].length - a[0].length);
  }
  for (const [k, code] of patterns) if (s.includes(k)) return code;
  return null;
}

/**
 * The saved weights, with every switched-off line at zero, so a line a
 * manager has stopped selling cannot pull a practice up the list.
 */
function effectiveWeights(saved) {
  const w = { ...(saved && typeof saved === 'object' ? saved : {}) };
  for (const r of rows) if (!r.active) w[r.code] = 0;
  return w;
}

module.exports = {
  DEFAULTS, effectiveWeights, set, all, active, find, codes, primary, name, label, abbr, markers, fromText, slug,
};
