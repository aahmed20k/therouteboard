// Everything about this particular business, loaded into the pure registries.
//
// The words the app uses (terms.js), the time zone (zone.js), who counts as a
// competitor (orgs.js) and the product lines (lines.js) are all held in
// memory so that pure modules can read them. This fills them from the
// database at boot and again after any of them is saved.

const db = require('./db');
const terms = require('./terms');
const zone = require('./zone');
const orgs = require('./orgs');
const lines = require('./lines');
const debriefwords = require('./debriefwords');

const KEYS = ['labels', 'timezone', 'competitors', 'base', 'support', 'debrief', 'healthcare'];

let loaded = null;

async function load() {
  const rows = await db.many('SELECT key, value FROM settings WHERE key = ANY($1)', [KEYS]);
  const by = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  terms.set(by.labels);
  require('./stages').setWords(terms.words());
  zone.set(by.timezone && by.timezone.zone);
  orgs.set(by.competitors);
  orgs.setOurs(by.base);
  const t = await db.many(
    `SELECT code, name, label, abbr, aliases, markers, products, active, sort_order, weight
       FROM therapies ORDER BY sort_order, code`
  );
  lines.set(t);
  loaded = {
    base: by.base || {},
    support: by.support || {},
    debrief: by.debrief || {},
    competitors: by.competitors || orgs.DEFAULTS,
    timezone: (by.timezone && by.timezone.zone) || null,
    healthcare: !!(by.healthcare && by.healthcare.on),
  };
  return loaded;
}

/** Load once, quietly, for code that runs before boot has finished. */
async function ensure() {
  if (!loaded) {
    try { await load(); } catch (e) { /* defaults stand */ }
  }
  return loaded || {};
}

/**
 * What a page needs to draw itself in this account's words. Signed out, only
 * the company name and the words — nothing about how to reach anybody.
 */
function view(signedIn) {
  const l = loaded || {};
  const base = l.base || {};
  const out = {
    company: { name: base.name || 'Route Board', short: base.short || base.name || '' },
    labels: terms.get(),
    words: terms.words(),
  };
  if (!signedIn) return out;
  return {
    ...out,
    lines: lines.all().map((x) => ({
      code: x.code, name: x.name, label: x.label, abbr: x.abbr,
      products: x.products, active: x.active, sort_order: x.sort_order,
    })),
    primary_line: lines.primary(),
    support: {
      name: (l.support && l.support.name) || '',
      role: (l.support && l.support.role) || '',
      tel: (l.support && l.support.tel) || '',
    },
    debrief: debriefwords.merge(l.debrief),
    timezone: zone.get(),
    healthcare: !!l.healthcare,
  };
}

async function save(key, value) {
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify(value)]
  );
  return load();
}

module.exports = { load, ensure, view, save, current: () => loaded || {} };
