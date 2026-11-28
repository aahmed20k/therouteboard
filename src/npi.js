// Asking the NPI registry where a practice actually is.
//
// The practice list came out of a claims workbook, so its addresses are
// wrong in the ordinary ways: the billing company's address instead of the
// office one, a missing suite number, a street the practice moved off two
// years ago. Today a rep finds out by driving there, which costs an
// afternoon and tells nobody else.
//
// NPPES — the public registry behind every NPI — is free, needs no key, and
// holds the address each prescriber filed with Medicare. It is not the truth
// either: plenty of prescribers file their billing office, which is exactly
// the error we are looking for in our own data. So this never changes an
// address. It records what the registry said and whether it differs, and a
// manager decides which of the two is right.
//
// The lookup is injected rather than imported. Everything in here except
// `run` is a pure function of its arguments, so the comparison can be tested
// without a network, and the runner can be tested with a lookup that counts
// how often it was called.
//
// Deliberately NOT here: rebuilding the clusters. An address change moves a
// practice on the map, and the clusters are built from where practices are —
// but rebuilding them is a decision with a route-shaped blast radius, and a
// check that quietly reshuffled everybody's territory because a registry
// disagreed about a suite number would be the worst kind of helpful. The
// Data screen offers the rebuild as its own button, after the manager has
// accepted the addresses they mean to accept.

const { normalizeAddress } = require('./normalize');

const ENDPOINT = 'https://npiregistry.cms.hhs.gov/api/';
const VERSION = '2.1';

// How hard to lean on a free public service.
//
// NPPES publishes no rate limit, which is not permission to find out where
// it is. One request at a time with a pause between them takes a 790-row
// provider list about seven minutes, which is a background job's worth of
// time and nobody's idea of a problem — and it is run perhaps once a month.
const GAP_MS = 500;
const TIMEOUT_MS = 10000;

// A lookup is worth repeating eventually — practices move — but not on every
// run. Thirty days: long enough that a monthly re-run does no work twice,
// short enough that a move is noticed in the quarter it happened.
const STALE_DAYS = 30;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The practice-location address out of an NPPES result, if it has one.
 *
 * A registry record carries two or more addresses: the mailing address and
 * the practice location. The mailing one is frequently a PO box or the
 * billing company, so taking the first address in the list — which is what
 * the obvious version of this does — compares our office address against
 * somebody's post room and reports a difference at nearly every practice.
 */
function practiceAddress(result) {
  const list = (result && result.addresses) || [];
  const loc = list.find((a) => a && a.address_purpose === 'LOCATION');
  if (!loc) return null;
  return {
    addr: [loc.address_1, loc.address_2].filter(Boolean).join(' ').trim() || null,
    city: loc.city || null,
    state: loc.state || null,
    // NPPES gives nine digits with no hyphen. The first five are the ones
    // anybody compares.
    zip: loc.postal_code ? String(loc.postal_code).slice(0, 5) : null,
    phone: loc.telephone_number || null,
  };
}

/** What the registry calls this prescriber's organisation, or them. */
function registryName(result) {
  const b = (result && result.basic) || {};
  return b.organization_name
    || [b.first_name, b.last_name].filter(Boolean).join(' ')
    || null;
}

/**
 * Does the registry's address agree with ours?
 *
 * Compared on the normalised street and the ZIP, and nothing else. The city
 * is unreliable on both sides — half the Cincinnati suburbs file as
 * "Cincinnati" and half as their own township, and the practice list does
 * the same thing inconsistently — so comparing it produces differences that
 * are about naming rather than about where the building is. A suite number
 * is dropped by normalizeAddress for the same reason: "4600 Smith Rd Ste
 * 200" and "4600 Smith Rd" are the same front door.
 */
function compare(ours, theirs) {
  if (!theirs || !theirs.addr) return 'missing';
  const a = normalizeAddress(ours && ours.addr);
  const b = normalizeAddress(theirs.addr);
  if (!a) return 'missing';
  const zipA = String((ours && ours.zip) || '').slice(0, 5);
  const zipB = String(theirs.zip || '').slice(0, 5);
  // A matching street in a different ZIP is two different streets with the
  // same name, which Ohio has plenty of.
  if (a === b && (!zipA || !zipB || zipA === zipB)) return 'match';
  return 'differs';
}

/**
 * Turn one NPPES response into the row to store.
 *
 * @param body  the parsed JSON NPPES returned
 * @param site  { addr, zip } as we hold it
 */
function readLookup(body, site) {
  const results = (body && body.results) || [];
  if (!results.length) {
    return { verdict: 'unknown', reg_name: null, reg_addr: null, reg_city: null,
      reg_state: null, reg_zip: null, reg_phone: null };
  }
  const r = results[0];
  const at = practiceAddress(r);
  return {
    verdict: compare(site, at),
    reg_name: registryName(r),
    reg_addr: at ? at.addr : null,
    reg_city: at ? at.city : null,
    reg_state: at ? at.state : null,
    reg_zip: at ? at.zip : null,
    reg_phone: at ? at.phone : null,
  };
}

/** The one network call, kept apart so the rest of this file needs none. */
async function fetchNpi(npi, { timeout = TIMEOUT_MS } = {}) {
  const url = `${ENDPOINT}?version=${VERSION}&number=${encodeURIComponent(npi)}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`registry answered ${res.status}`);
    return await res.json();
  } finally { clearTimeout(t); }
}

/**
 * Which providers still need looking up.
 *
 * Active prescribers at active practices, whose NPI either has never been
 * checked or was checked longer ago than STALE_DAYS — except ones whose
 * difference a manager has already answered, which stay answered.
 */
async function due({ store, limit = 500, staleDays = STALE_DAYS }) {
  return store.many(
    `SELECT DISTINCT ON (p.npi) p.npi, p.site_id, s.addr, s.zip, s.name
       FROM providers p
       JOIN sites s ON s.id = p.site_id
       LEFT JOIN npi_checks c ON c.npi = p.npi
      WHERE p.active AND s.active AND p.npi IS NOT NULL AND p.npi <> ''
        AND (c.npi IS NULL
             OR (c.resolved IS NULL
                 AND c.checked_at < now() - ($2::int * interval '1 day')))
      ORDER BY p.npi, p.id
      LIMIT $1`,
    [limit, staleDays],
  );
}

/**
 * Run the check.
 *
 * Returns a tally rather than the rows: this is a background job and the
 * thing anybody wants from it is "how many differ now".
 *
 * @param lookup  async (npi) => parsed NPPES body. Injected so this is
 *                testable without a network and so the throttle can be
 *                turned off in a test without turning it off in the app.
 */
async function run({
  store, lookup = fetchNpi, limit = 500, gap = GAP_MS,
  staleDays = STALE_DAYS, log = console,
} = {}) {
  const rows = await due({ store, limit, staleDays });
  const tally = { looked_up: 0, match: 0, differs: 0, missing: 0, unknown: 0, error: 0 };

  for (const row of rows) {
    let read;
    try {
      read = readLookup(await lookup(row.npi), row);
    } catch (e) {
      // An error is stored like any other verdict, so a run that half fails
      // does not look like a run that found nothing — and so the next run
      // can tell "we asked and it broke" from "we never asked".
      read = { verdict: 'error', reg_name: null, reg_addr: null, reg_city: null,
        reg_state: null, reg_zip: null, reg_phone: null };
      log.error(`npi ${row.npi}: ${e.message}`);
    }
    tally.looked_up += 1;
    tally[read.verdict] += 1;
    await store.query(
      `INSERT INTO npi_checks (npi, site_id, reg_name, reg_addr, reg_city, reg_state,
                               reg_zip, reg_phone, verdict, checked_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
       ON CONFLICT (npi) DO UPDATE SET
         site_id = EXCLUDED.site_id, reg_name = EXCLUDED.reg_name,
         reg_addr = EXCLUDED.reg_addr, reg_city = EXCLUDED.reg_city,
         reg_state = EXCLUDED.reg_state, reg_zip = EXCLUDED.reg_zip,
         reg_phone = EXCLUDED.reg_phone, verdict = EXCLUDED.verdict,
         checked_at = now()`,
      [row.npi, row.site_id, read.reg_name, read.reg_addr, read.reg_city,
        read.reg_state, read.reg_zip, read.reg_phone, read.verdict],
    );
    if (gap) await sleep(gap);
  }
  return { ...tally, remaining: Math.max(0, rows.length === limit ? 1 : 0) };
}

module.exports = {
  run, due, readLookup, compare, practiceAddress, registryName, fetchNpi,
  GAP_MS, STALE_DAYS, ENDPOINT,
};
