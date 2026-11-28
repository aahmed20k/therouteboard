const express = require('express');
const { words: W } = require('../terms');
const zone = require('../zone');
const multer = require('multer');
const os = require('os');
const fs = require('fs');
const db = require('../db');
const auth = require('../auth');
const events = require('../events');
const { guardIds } = require('../params');
const scoring = require('../scoring');
const { listSites, getSite, SITE_SELECT, decorate, scoringConfig } = require('../siteQuery');
const { parseWorkbook, ZIP_CENTROIDS } = require('../importer');
const { normalizeAddress, cleanText, tierFor, CADENCE, isIgRelevant } = require('../normalize');
const geojob = require('../geojob');
const geocode = require('../geocode');
const clustering = require('../clustering');
const followups = require('../followups');
const archive = require('../archive');
const photos = require('../photos');
const introemail = require('../introemail');
const opportunity = require('../opportunity');
const siteRollup = require('../rollup');
const notify = require('../notify');
const { todayIn, isDateString, businessTz } = require('../clock');
const { routable, intelLine } = require('../callqueue');
const appts = require('../appointments');
const rules = require('../visitrules');
const attribution = require('../attribution');
const stages = require('../stages');
const stagestore = require('../stagestore');
const npi = require('../npi');
// The handler for /dashboard has a local `attribution` of its own — the
// summary it returns — so reaching the module from inside it is a
// use-before-initialisation error, not a shadowed read. Captured here under a
// name nothing shadows.
const ATTRIB_WINDOW_DAYS = attribution.WINDOW_DAYS;

// How close a rep has to be passing for a day to be worth offering a practice.
//
// Two miles, which is under the 2.5 the clusters are built at. Deliberately
// tighter: a cluster is "would you drive these together", and this is the
// narrower "are you going past the door anyway". Widening it would start
// offering a caller days that mean a real detour, which is the thing the
// whole feature exists to avoid.
const NEARBY_MI = 2;
const carryover = require('../carryover');
const referrals = require('../referrals');
const stuck = require('../stuck');
const { plannedStops, closeIfDone } = require('../planned');
const nophi = require('../nophi');
const dataedit = require('../dataedit');

const router = express.Router();

// Totals by therapy line, read off each site's own mix rather than the legacy
// n_ig column. A line with nobody on it does not appear at all, which is what
// stops the screens announcing "0 IG prescribers of 0".
const mixOf = (s) => (s && s.therapy_mix) || {};
const therapyProviders = (s) =>
  Object.values(mixOf(s)).reduce((a, m) => a + Number((m && m.providers) || 0), 0);
const therapySplit = (s) =>
  Object.values(mixOf(s)).reduce((a, m) => a + Number((m && m.split) || 0), 0);

function therapyTotals(sites) {
  const out = {};
  for (const s of sites) {
    for (const [code, m] of Object.entries(mixOf(s))) {
      const n = Number((m && m.providers) || 0);
      if (!n) continue;
      const row = out[code] || (out[code] = { code, label: scoring.THERAPY_LABEL[code] || code,
        providers: 0, split: 0, sites: 0 });
      row.providers += n;
      row.split += Number((m && m.split) || 0);
      row.sites += 1;
    }
  }
  return Object.values(out).sort((a, b) => b.providers - a.providers);
}
guardIds(router);   // a bad id is a 400, not a 500
const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// How many prescribers a site has on lines we provide, across all of them.
const relevantCount = (s) => {
  const mix = s.therapy_mix || {};
  const n = Object.values(mix).reduce((t, m) => t + Number((m || {}).providers || 0), 0);
  return n || Number(s.n_ig || 0);
};
const { requireAuth, requirePermission, publicUser } = auth;

// ---------------------------------------------------------------- session ---

router.post('/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};

  // Before the password is even looked at. Twelve rounds of bcrypt is a
  // quarter of a second of CPU, so checking the limit afterwards would make
  // a flood of guesses a way to exhaust the instance whether or not any of
  // them were right. See the note in src/auth.js on why the two limits are
  // so far apart.
  const wait = auth.blockedFor(email, req.ip);
  if (wait) {
    res.set('Retry-After', String(wait));
    return res.status(429).json({
      error: 'Too many sign-in attempts. Try again in a few minutes.',
      retry_after: wait,
    });
  }

  const user = await auth.findByEmail(email);
  const ok = user && await auth.verifyPassword(String(password || ''), user.password_hash);
  if (!ok) {
    auth.recordFailure(email, req.ip);
    // same message either way: do not reveal which accounts exist
    return res.status(401).json({ error: 'Email or password is not right.' });
  }
  auth.clearFailures(email);
  // Signing in with your own password settles any reset link that was issued
  // and never used: it cannot be the way in any more, and leaving it alive
  // means a link in somebody's inbox still opens this account.
  await db.query(
    `UPDATE users SET last_login_at = now(),
            invite_token = NULL, invite_expires = NULL, must_set_password = FALSE
      WHERE id = $1`, [user.id]);
  // On a session id this browser has never held — see auth.signIn.
  const me = await auth.signIn(req, user);
  return res.json({ user: me });
}));

// A brand-new deployment with no accounts looks exactly like a wrong password:
// both just refuse you. This lets the sign-in page tell the difference. It says
// nothing about who exists — only whether anyone does — and once one account is
// made it is permanently false.
router.get('/needs-setup', wrap(async (req, res) => {
  const r = await db.one('SELECT count(*)::int n FROM users');
  res.json({ needs_setup: r.n === 0 });
}));

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

router.get('/me', (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Not signed in.' });
  res.json({
    user: req.user,
    can: auth.CAN[req.user.role] || [],
    prefs: { ...PREF_DEFAULTS, ...(req.user.prefs || {}) },
    pref_options: PREF_OPTIONS,
  });
});

// ---- per-person interface settings ---------------------------------------
//
// Display choices only: nothing here changes what someone may see or do, so
// a bad value is a cosmetic problem, not a security one. They are still
// validated against a fixed list, because the front end switches on them and
// an unknown value would silently do nothing.
const PREF_DEFAULTS = {
  start: 'auto', density: 'comfortable', text: 'normal', hidden_tabs: [],
  // Dashboard sections this person keeps folded away. Saved rather than held
  // in the page, because a manager who folds the history away on Monday means
  // it on Tuesday, and a dashboard that springs back to full length every
  // morning teaches people to stop folding it.
  shut_blocks: [],
};
// The sections that can be folded. Only the backward-looking ones: the blocks
// that need a decision today are not foldable, because a dashboard whose
// actionable half can be hidden is a dashboard that stops being looked at.
const FOLDABLE = ['week', 'month', 'charts', 'phones', 'stages'];
const PREF_OPTIONS = {
  start: [
    { value: 'auto', label: 'Wherever my role normally starts' },
    { value: '/dashboard', label: 'Dashboard' },
    { value: '/manage', label: 'Manage' },
    { value: '/calls', label: 'Calls' },
    { value: '/intake', get label() { return `${W().Referrals}`; } },
    { value: '/sites', label: 'Sites' },
    { value: '/route', label: 'My route' },
  ],
  density: [
    { value: 'comfortable', label: 'Comfortable' },
    { value: 'compact', label: 'Compact — more on screen at once' },
  ],
  text: [
    { value: 'small', label: 'Small' },
    { value: 'normal', label: 'Normal' },
    { value: 'large', label: 'Large — easier in a car' },
  ],
};
const TABS = ['/dashboard', '/manage', '/route', '/calls', '/intake', '/sites'];

router.put('/me/prefs', requireAuth, wrap(async (req, res) => {
  const b = req.body || {};
  const next = { ...PREF_DEFAULTS, ...(req.user.prefs || {}) };

  for (const key of ['start', 'density', 'text']) {
    if (!(key in b)) continue;
    const ok = PREF_OPTIONS[key].some((o) => o.value === b[key]);
    if (!ok) return res.status(400).json({ error: `"${b[key]}" is not a choice for ${key}.` });
    next[key] = b[key];
  }

  if ('shut_blocks' in b) {
    if (!Array.isArray(b.shut_blocks)) {
      return res.status(400).json({ error: 'shut_blocks must be a list.' });
    }
    const bad = b.shut_blocks.find((t) => !FOLDABLE.includes(t));
    if (bad) return res.status(400).json({ error: `"${bad}" is not a dashboard section.` });
    next.shut_blocks = [...new Set(b.shut_blocks)];
  }

  if ('hidden_tabs' in b) {
    if (!Array.isArray(b.hidden_tabs)) {
      return res.status(400).json({ error: 'hidden_tabs must be a list.' });
    }
    const bad = b.hidden_tabs.find((t) => !TABS.includes(t));
    if (bad) return res.status(400).json({ error: `"${bad}" is not a tab.` });
    // Hiding the page you start on would strand you there with no way back,
    // so the start page is never hideable.
    next.hidden_tabs = [...new Set(b.hidden_tabs)].filter((t) => t !== next.start);
  }

  await db.query('UPDATE users SET prefs = $2 WHERE id = $1', [req.user.id, next]);
  res.json({ prefs: next });
}));

// Is this invite link still good? An invite is single use, so someone who
// bookmarks it and comes back later needs to be told to sign in instead of
// being shown a password form that cannot work. Returns nothing about who the
// invite belongs to — only whether it is still open.
router.get('/invite/check', wrap(async (req, res) => {
  const token = String(req.query.token || '');
  const row = token && await db.one(
    `SELECT 1 FROM users
      WHERE invite_token = $1 AND active
        AND (invite_expires IS NULL OR invite_expires > now())`,
    [token]
  );
  res.json({ valid: Boolean(row) });
}));

router.post('/invite/accept', wrap(async (req, res) => {
  const { token, password } = req.body || {};
  const user = await auth.acceptInvite(String(token || ''), String(password || ''));
  // A fresh session id, same as a sign-in — this IS a sign-in. And every
  // other session for this account goes, because an accepted invite on an
  // account that already had a password is a reset, and the whole point of
  // a reset is that whoever was in there is not any more.
  const me = await auth.signIn(req, user);
  const ended = await auth.endOtherSessions(user.id, req.sessionID);
  res.json({ user: me, other_sessions_ended: ended });
}));

router.get('/settings/base', requireAuth, wrap(async (req, res) => {
  res.json(await db.getSetting('base'));
}));

// ------------------------------------------------------------------ sites ---

// A page at a time. Filtering, sorting and the totals all run over the whole
// book, because a header that says "412 of 3,143" has to count 3,143 — but
// only one page is serialised. Returning every site cost 5.3 MB at 3,143
// practices, and the screen shows sixty, so the browser was parsing the
// entire database to render a sixteenth of it.
//
// `limit=all` is there for a caller that genuinely wants the whole list, and
// it is opt-in on purpose: a screen written next year that calls this with no
// parameters should get sixty rows, not five megabytes. Nothing inside the
// server uses it — the route builder and the exports call listSites() directly
// rather than their own HTTP endpoint — so today it is the tests and anything
// wired up later.
const PAGE_DEFAULT = 60;
const PAGE_MAX = 500;

// Finding a practice by address, or making it.
//
// Shared by intake typing a practice onto a referral and a manager adding one
// on the Sites tab, because the hard part is the same in both and must not be
// solved twice: deciding whether this is a practice already in the book.
//
// Two lookups, because a practice has two addresses once somebody has
// corrected one.
//
// addr_key is the practice's identity in the source file and deliberately
// never moves: the importer matches rows to practices by it, so changing it
// when a human fixes an address would mean the next import could not find the
// practice and would create a second one — the exact duplicate this is trying
// to avoid, arrived at from the other direction.
//
// So a corrected practice keeps a key that is no longer its address, and
// somebody typing the RIGHT address would not find it. The second lookup
// closes that: among the practices nearby, is there one whose current address
// normalises to what was typed.
//
// Two things this gets wrong if narrowed too far, both found by tests rather
// than by thinking about it:
//
//   - Scoping on the ZIP alone means an address typed without one makes the
//     duplicate anyway, and a practice read off a fax often has a street and
//     a town and no ZIP. So: ZIP when there is one, town when there is not.
//   - Filtering on active means a RETIRED practice cannot be found by its
//     corrected address, so a referral for it makes a second practice instead
//     of waking the first one up.
//
// `source` is what name_source is set to and decides how the next import
// treats the name: 'manual' is protected by the importer's preserve-manual
// rule, 'intake' is not, because a name typed off a fax in a hurry should not
// outrank the account list.
async function findOrCreateSite(fields, { source = 'intake', verified = false } = {}) {
  const name = cleanText(fields.name);
  const addrKey = normalizeAddress(fields.addr);
  if (!name) return { error: `Give the ${W().office} a name.` };
  if (!addrKey) {
    return {
      error: `Give the ${W().office} a street address — it is what tells two ${W().offices} apart.`,
    };
  }

  const zip = fields.zip ? String(fields.zip).trim().slice(0, 10) : null;
  const city = cleanText(fields.city);

  let existing = await db.one('SELECT id FROM sites WHERE addr_key = $1', [addrKey]);
  if (!existing && (zip || city)) {
    const near = zip
      ? await db.many('SELECT id, addr FROM sites WHERE zip = $1 AND addr IS NOT NULL', [zip])
      : await db.many(
        'SELECT id, addr FROM sites WHERE lower(city) = lower($1) AND addr IS NOT NULL', [city]);
    const hit = near.find((r) => normalizeAddress(r.addr) === addrKey);
    if (hit) existing = { id: hit.id };
  }
  if (existing) {
    // Already in the book. Reuse it and change nothing about it: a name typed
    // in a hurry must not rename a practice the whole app refers to.
    return { id: existing.id, created: false };
  }

  const centroid = (zip && ZIP_CENTROIDS[zip]) || null;
  // Zones are worked out across the whole book at import time, so a new ZIP
  // has no zone until the next import. Borrowing the zone of a practice
  // already in the same ZIP is right far more often than null, and null is
  // the honest answer when there is nothing to borrow from.
  const nearby = zip
    ? await db.one(
      'SELECT zone_id FROM sites WHERE zip = $1 AND zone_id IS NOT NULL LIMIT 1', [zip])
    : null;
  const tier = tierFor(0);
  const made = await db.one(
    `INSERT INTO sites (addr_key, name, name_source, name_verified, addr, city, state, zip,
                        phone, lat, lng, geo_source, zone_id, tier, cadence_days)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'zip_centroid',$12,$13,$14)
     RETURNING id`,
    [addrKey, name, source, verified, cleanText(fields.addr), city,
      cleanText(fields.state) || 'OH', zip, cleanText(fields.phone),
      centroid ? centroid[0] : null, centroid ? centroid[1] : null,
      nearby ? nearby.zone_id : null, tier, CADENCE[tier]]
  );
  return { id: made.id, created: true };
}

// What the practice list actually puts on screen.
//
// A row in that list shows a name, a tier, the area, the prescriber mix, how
// long since a visit and a status chip. The full record has seventy-seven
// fields on it: the sales pitch, the specialty breakdown, who it is assigned
// to, the intel notes, the routing contact, and about thirty columns that are
// null on most practices. None of that is read until somebody opens the
// sheet, and opening the sheet fetches /api/sites/:id anyway.
//
// So ?fields=list sends the sixteen the list reads. On the real territory
// that is the difference between roughly 120 KB and under 40 KB, on a phone,
// in a car, in Darke County. Anything not asking for it still gets the whole
// record, because the assign screen and the search boxes read different
// fields again and they fetch twelve rows at a time.
//
// Adding a field to a row? Add it here too, or it will be undefined in the
// list and present everywhere you test it.
const LIST_FIELDS = [
  'id', 'name', 'tier', 'lead', 'dom_category', 'city', 'zone', 'zip',
  'lat', 'lng', 'last_visit_at', 'overdue', 'do_not_call', 'visit_policy',
  'n_providers', 'therapy_mix',
  // How far the practice has got. Four more small fields on a row that
  // already carries sixteen — and without them anything reading the list
  // sees every practice as Unknown, which is worse than not showing it.
  'stage', 'stage_label', 'stage_hold', 'stage_since',
  // Which patch of map it sits in. Calls are handed out a cluster at a time
  // now, and without this every row reads as unclustered on the client —
  // the same trap 'stage' fell into.
  'cluster_id',
];

function forList(s) {
  const out = {};
  for (const k of LIST_FIELDS) out[k] = s[k];
  return out;
}

router.get('/sites', requireAuth, requirePermission('sites:read'), wrap(async (req, res) => {
  const sites = await listSites();
  const { zone, tier, specialty, opportunity, q, sort, therapy, fields } = req.query;
  const wantsAll = String(req.query.limit || '').toLowerCase() === 'all';
  const limit = wantsAll ? Infinity
    : Math.max(1, Math.min(PAGE_MAX, Number(req.query.limit) || PAGE_DEFAULT));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  let out = sites;

  if (zone) out = out.filter((s) => s.zone === zone);
  // A zone is a county; a cluster is the handful of practices you would park
  // once for. Filtering by one is how you check a patch of the map rather
  // than a region of it — and how you see what is left in a cluster the Map
  // has just drawn in red.
  const cluster = Number(req.query.cluster);
  if (Number.isInteger(cluster) && cluster > 0) {
    out = out.filter((s) => Number(s.cluster_id) === cluster);
  }
  // The town, as its own filter.
  //
  // A cluster is the handful you would park once for; a town is everywhere in
  // the town. They are different questions — "what is left in Ci3" and "show
  // me Beavercreek" — and before this only the first could be asked, so the
  // cluster dropdown was being used as a town filter it was never shaped for.
  const city = String(req.query.city || '').trim();
  if (city) out = out.filter((s) => String(s.city || '') === city);

  // Been to yet, or not.
  //
  // "visited" means somebody has actually been through the door at some
  // point, not that it is due or assigned — the question is which half of the
  // book has been worked at all.
  const visited = String(req.query.visited || '');
  if (visited === 'yes') out = out.filter((s) => !!s.last_visit_at);
  else if (visited === 'no') out = out.filter((s) => !s.last_visit_at);

  if (tier) out = out.filter((s) => s.tier === tier);
  // How far they have got. The dashboard's six counts link straight here, so
  // "twelve at Qualified" has a list behind it rather than being a number a
  // manager has to go and reconstruct. 'held' is the parked ones, which are
  // deliberately not in any of the six columns.
  const stageQ = String(req.query.stage == null ? '' : req.query.stage);
  if (stageQ === 'held') {
    out = out.filter((s) => !!s.stage_hold);
  } else if (/^[0-5]$/.test(stageQ)) {
    out = out.filter((s) => Number(s.stage || 0) === Number(stageQ) && !s.stage_hold);
  }
  // Where a practice stands with the phones. The Calling tab used to pull the
  // whole book and sift it in the browser, which meant the "uncalled" list was
  // really "uncalled among whatever we happened to download".
  const callState = req.query.call_state;
  if (callState === 'uncalled') {
    out = out.filter((s) => !s.intel_verified_at && !s.do_not_call);
  } else if (callState === 'maybe') out = out.filter((s) => s.lead === 'maybe');
  else if (callState === 'lead') out = out.filter((s) => s.lead === 'lead');
  else if (callState === 'assigned') out = out.filter((s) => Boolean(s.assigned_to));
  else if (callState === 'callable') out = out.filter((s) => !s.do_not_call);
  // only the sites that prescribe one particular line
  if (therapy) {
    out = out.filter((s) => Number(((s.therapy_mix || {})[therapy] || {}).providers || 0) > 0);
  }
  if (specialty) {
    out = out.filter((s) => (s.specialties || []).some((x) => x.name === specialty));
  }
  // "On a line we serve" means any line, not IG. A practice imported from the
  // asthma book has asthma prescribers and no IG ones, and filtering it out of
  // its own list was the same IG-centric assumption that had every screen
  // announcing "0 IG prescribers of 0".
  const onOurLines = (s) => Object.values(s.therapy_mix || {})
    .some((m) => Number((m || {}).providers || 0) > 0) || s.n_ig > 0;

  if (opportunity === 'win') out = out.filter((s) => s.n_split > 0);
  else if (opportunity === 'locked') out = out.filter((s) => onOurLines(s) && s.n_split === 0);
  else if (opportunity === 'relevant') out = out.filter(onOurLines);
  else if (opportunity === 'due') out = out.filter((s) => s.overdue);
  else if (['rival', 'hospital', 'practice'].includes(opportunity)) {
    out = out.filter((s) => s.dom_category === opportunity);
  }
  if (q) {
    const needle = String(q).toLowerCase();
    const ids = new Set(
      (await db.many(
        `SELECT DISTINCT site_id FROM providers
         WHERE active AND (lower(name) LIKE $1 OR npi LIKE $1 OR lower(coalesce(sends_to_org,'')) LIKE $1)`,
        [`%${needle}%`]
      )).map((r) => r.site_id)
    );
    out = out.filter((s) =>
      ids.has(s.id) ||
      `${s.name} ${s.addr} ${s.city || ''} ${s.zip || ''}`.toLowerCase().includes(needle)
    );
  }

  const sorters = {
    score: (a, b) => b.score - a.score,
    win: (a, b) => b.n_split - a.n_split || b.win_pct - a.win_pct,
    size: (a, b) => b.n_ig - a.n_ig || b.n_providers - a.n_providers,
    stale: (a, b) => (scoring.daysSince(b.last_visit_at) ?? 1e5) - (scoring.daysSince(a.last_visit_at) ?? 1e5),
    name: (a, b) => a.name.localeCompare(b.name),
  };
  out = [...out].sort(sorters[sort] || sorters.score);

  const page = wantsAll ? out : out.slice(offset, offset + limit);

  res.json({
    total: sites.length,
    count: out.length,
    offset: wantsAll ? 0 : offset,
    limit: wantsAll ? out.length : limit,
    // Every specialty in the book, so the filter dropdown can be built without
    // downloading the book. Taken from the unfiltered list on purpose: the
    // options must not vanish as the rep narrows the list with them.
    facets: {
      specialties: [...new Set(sites.flatMap((s) =>
        (s.specialties || []).map((x) => x.name).filter(Boolean)))].sort(),
      // Towns, with how many practices are in each, so the dropdown can say
      // "Cincinnati (64)" rather than listing forty names in no order and
      // leaving the reader to find out which ones are worth opening. From the
      // unfiltered book for the same reason as the specialties above: an
      // option must not disappear because it was used.
      cities: [...sites.reduce((m, s) => {
        const c = String(s.city || '').trim();
        if (c) m.set(c, (m.get(c) || 0) + 1);
        return m;
      }, new Map())].map(([name, n]) => ({ name, n }))
        .sort((a, b) => (b.n - a.n) || a.name.localeCompare(b.name)),
    },
    totals: {
      providers: out.reduce((a, s) => a + Number(s.n_providers), 0),
      // Per line, not IG alone. IG is the only line with data today because
      // it is the only book that has been imported, but the screens must not
      // say "IG" where they mean "the lines we serve" — the moment the second
      // book lands, every one of those labels is wrong.
      by_therapy: therapyTotals(out),
      on_our_lines: out.reduce((a, s) => a + therapyProviders(s), 0),
      with_splitters: out.filter((s) => therapySplit(s) > 0).length,
      due: out.filter((s) => s.overdue).length,
    },
    sites: fields === 'list' ? page.map(forList) : page,
  });
}));

// ---- practices the spreadsheets have stopped mentioning -------------------
//
// Reported, never acted on automatically. A site missing from the last import
// usually means the import was narrower, not that the practice closed — so
// the endpoint hands back the facts (when it was last in a file, how many
// imports have happened since, and whether anyone has actually been there)
// and a manager decides.
router.get('/sites/stale', requireAuth, requirePermission('sites:write'), wrap(async (req, res) => {
  const days = Math.max(1, Math.min(3650, Number(req.query.days) || 180));
  const rows = await db.many(
    `SELECT s.id, s.name, s.city, z.name AS zone, s.tier, s.n_providers,
            s.last_seen_at, s.lead,
            b.filename AS last_seen_file,
            (SELECT count(*)::int FROM import_batches i
              WHERE i.created_at > s.last_seen_at)            AS imports_since,
            lv.checked_in_at                                   AS last_visit_at,
            (SELECT count(*)::int FROM visits v
              WHERE v.site_id = s.id AND v.status = 'complete') AS visits,
            (SELECT count(*)::int FROM calls c WHERE c.site_id = s.id) AS calls
       FROM sites s
       LEFT JOIN zones z ON z.id = s.zone_id
       LEFT JOIN import_batches b ON b.id = s.last_seen_batch
       LEFT JOIN LATERAL (
         SELECT v.checked_in_at FROM visits v
          WHERE v.site_id = s.id AND v.status = 'complete'
          ORDER BY v.checked_in_at DESC LIMIT 1) lv ON TRUE
      WHERE s.active
        AND (s.last_seen_at IS NULL OR s.last_seen_at < now() - ($1 || ' days')::interval)
      ORDER BY s.last_seen_at NULLS FIRST, s.name`,
    [days]
  );
  const batches = await db.one('SELECT count(*)::int AS n FROM import_batches');
  res.json({ days, imports_total: batches.n, sites: rows });
}));

// Retiring them is a separate, explicit act — and reversible, because `active`
// is a flag rather than a delete. Everything the practice ever did stays.
router.post('/sites/deactivate', requireAuth, requirePermission('sites:write'), wrap(async (req, res) => {
  const ids = Array.isArray((req.body || {}).site_ids)
    ? req.body.site_ids.map(Number).filter(Number.isInteger) : [];
  if (!ids.length) return res.status(400).json({ error: `Pick at least one ${W().office}.` });
  const on = (req.body || {}).active === true;
  const { rowCount } = await db.query(
    'UPDATE sites SET active = $2, updated_at = now() WHERE id = ANY($1::int[])', [ids, on]
  );
  console.warn(`${on ? 'REACTIVATED' : 'RETIRED'} ${rowCount} site(s) by ${req.user.email}`);
  res.json({ changed: rowCount, active: on });
}));

router.get('/sites/:id', requireAuth, requirePermission('sites:read'), wrap(async (req, res) => {
  const site = await getSite(Number(req.params.id));
  if (!site) return res.status(404).json({ error: 'No such site.' });
  res.json(site);
}));

// Correcting a practice. The claims workbook is wrong about names, addresses
// and phone numbers in ordinary ways, and a rep who parks outside knows it
// within thirty seconds. See src/dataedit.js for why a correction has to
// outrank the next import rather than merely precede it.
const ADDRESS_FIELDS = ['addr', 'city', 'state', 'zip'];

router.patch('/sites/:id', requireAuth, requirePermission('sites:write'), wrap(async (req, res) => {
  const id = Number(req.params.id);
  const prior = await db.one(
    `SELECT id, name, phone, addr, city, state, zip, tier, cadence_days, best_window,
            notes, active, name_verified, lat, lng, geo_source, zone_id, edited_fields
       FROM sites WHERE id = $1`, [id]
  );
  if (!prior) return res.status(404).json({ error: 'No such site.' });

  let asked;
  try {
    asked = dataedit.readFields(dataedit.SITE_FIELDS, req.body);
  } catch (e) {
    if (!(e instanceof dataedit.BadInput)) throw e;
    return res.status(400).json(e.no_patient_details
      ? { error: e.message, no_patient_details: true } : { error: e.message });
  }

  // A form posts every box it has, not the one that changed. Without this a
  // save that touched the phone number would log eight edits and claim the
  // name and the address as hand-owned, which is how the importer stops
  // updating a practice nobody ever corrected.
  const fields = dataedit.changedOnly(asked, prior);
  if (!Object.keys(fields).length) {
    return res.json({ ...await getSite(id), unchanged: true });
  }

  const movedAddress = ADDRESS_FIELDS.some((k) => k in fields);
  // Coordinates somebody typed, or a rep confirmed by standing there, are
  // better than anything derivable from a street address and are never
  // thrown away by an address correction.
  const geoIsOurs = !['manual', 'rep_confirmed'].includes(prior.geo_source);
  const typedCoords = 'lat' in fields || 'lng' in fields;

  let zoneNote = null;
  await db.tx(async (client) => {
    const { sets, vals } = dataedit.assignments(fields, id);

    if (typedCoords) sets.push(`geo_source = 'manual'`);

    // A caller was told the practice is not at this address, and somebody has
    // now changed the address. The complaint has been dealt with, so the flag
    // that keeps the practice off routes comes off with it.
    if (movedAddress) {
      sets.push('addr_suspect_at = NULL', 'addr_suspect_by = NULL',
        'addr_suspect_note = NULL');
    }

    const owns = dataedit.ownedBy(fields);
    if (owns.length) {
      vals.push(owns);
      // Append only what is not already there, so saving the same correction
      // twice does not grow the array.
      sets.push(`edited_fields = (
        SELECT array_agg(DISTINCT f) FROM unnest(edited_fields || $${vals.length}::text[]) f)`);
    }
    // The old one-off flag for the name still drives the "came from a billing
    // organization" warning, so a typed name sets it rather than leaving the
    // warning up over a name somebody just fixed.
    if ('name' in fields && !('name_verified' in fields)) sets.push('name_verified = TRUE');

    sets.push('updated_at = now()');
    await client.query(`UPDATE sites SET ${sets.join(', ')} WHERE id = $1`, vals);
    await dataedit.record(client, {
      subject: 'site', siteId: id, userId: req.user.id, fields, prior,
    });
  });

  // Placing the new address. Outside the transaction on purpose: this is a
  // network call to the Census geocoder and the write must not be held open
  // waiting for it. Best effort — a failure leaves the practice on its ZIP
  // centroid, where the manager's existing geocoding run will find it.
  let placed = null;
  if (movedAddress && geoIsOurs && !typedCoords) {
    const after = await db.one('SELECT addr, city, state, zip FROM sites WHERE id = $1', [id]);
    let hit = null;
    try {
      hit = await geocode.geocodeOne(after.addr, after.city, after.state, after.zip);
    } catch (e) {
      console.error(`could not reach the geocoder for site ${id}: ${e.message}`);
    }
    if (hit) {
      await db.query(
        `UPDATE sites SET lat = $2, lng = $3, geo_source = 'geocoded', updated_at = now()
          WHERE id = $1`, [id, hit.lat, hit.lng]
      );
      placed = 'geocoded';
    } else {
      // Whatever went wrong, the coordinates must not be left on the previous
      // address: the ZIP centre is a mile out and the old street is a county
      // out. Dropping to the centroid also puts the practice back in front of
      // the manager's geocoding run, which is what will eventually place it.
      // ZIP_CENTROIDS is [lat, lng], not {lat, lng}.
      const c = ZIP_CENTROIDS[after.zip];
      if (c) {
        await db.query(
          `UPDATE sites SET lat = $2, lng = $3, geo_source = 'zip_centroid', updated_at = now()
            WHERE id = $1`, [id, c[0], c[1]]
        );
        placed = 'zip_centroid';
      } else {
        placed = 'unplaced';
      }
    }
  }

  console.log(`site ${id} corrected by ${req.user.email}: ${Object.keys(fields).join(', ')}`);
  res.json({
    ...await getSite(id),
    corrected: Object.keys(fields),
    zone_note: zoneNote,
    placed,
  });
}));

// What has been corrected about this practice, newest first — the prescribers
// included, since "who changed this" is asked about the practice rather than
// about whichever table the field lives in.
router.get('/sites/:id/edits', requireAuth, requirePermission('sites:read'),
  wrap(async (req, res) => {
    const rows = await db.many(
      `SELECT e.subject, e.field, e.old_value, e.new_value, e.edited_at,
              u.name AS edited_by, p.name AS provider
         FROM data_edits e
         LEFT JOIN users u ON u.id = e.edited_by
         LEFT JOIN providers p ON p.id = e.provider_id
        WHERE e.site_id = $1
        ORDER BY e.edited_at DESC, e.id DESC
        LIMIT 60`, [Number(req.params.id)]
    );
    res.json(rows);
  }));

// A manager adding a practice by hand.
//
// The list came out of a claims workbook, so it has the practices that bill
// through the lines we care about and not the ones somebody heard about at a
// lunch. Until now the only ways to get a practice in were to re-import the
// whole workbook or to log a referral against it, which is backwards: the
// referral is the thing you are hoping for, not the way you record a door
// worth knocking on.
//
// Everything hard about this is in findOrCreateSite, which intake already
// uses. Typing an address that is already in the book returns that practice
// rather than making a second one — the list has enough duplicates from the
// workbook without the app adding more — and says so, so the person sees
// where it went.
//
// What differs from the intake path: name_source is 'manual' and the typed
// fields are recorded in edited_fields, so the next import treats them as
// corrections and leaves them alone. A practice somebody added on purpose
// should not be quietly renamed by a spreadsheet next month.
router.post('/sites', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const b = req.body || {};
    const got = await findOrCreateSite(b, { source: 'manual', verified: true });
    if (got.error) return res.status(400).json({ error: got.error });

    if (!got.created) {
      const had = await db.one(
        `SELECT s.id, s.name, s.addr, s.city, s.zip, s.active, z.name AS zone
           FROM sites s LEFT JOIN zones z ON z.id = s.zone_id WHERE s.id = $1`, [got.id]);
      // 200, not 409: nothing went wrong and there is nothing to retry. The
      // practice they wanted is in the book and this says which one, so the
      // screen can offer to open it.
      return res.json({
        ...had,
        created: false,
        already: true,
        message: had.active
          ? `${had.name} is already on the list.`
          : `${had.name} is on the list but was retired. Reactivate it rather than adding it again.`,
      });
    }

    // Typed by a person, so protected from the next import.
    const typed = ['name', 'addr', 'city', 'state', 'zip', 'phone']
      .filter((f) => cleanText(b[f]));
    await db.query(
      `UPDATE sites SET edited_fields = $2::text[], updated_at = now() WHERE id = $1`,
      [got.id, typed]
    );
    await dataedit.record(db, {
      subject: 'site', siteId: got.id, userId: req.user.id,
      fields: { name: cleanText(b.name), addr: cleanText(b.addr) }, prior: {},
    }).catch(() => {});

    console.log(`[sites] ${req.user.id} added site ${got.id} (${cleanText(b.name)})`);

    // Placing it. Outside any transaction and best effort, the same as the
    // correction path: a practice on its ZIP centre is a practice the
    // manager's geocoding run will find, and a practice with no coordinates
    // at all cannot be routed to at all.
    let placed = 'zip_centroid';
    try {
      const hit = await geocode.geocodeOne(
        cleanText(b.addr), cleanText(b.city), cleanText(b.state) || 'OH',
        b.zip ? String(b.zip).trim() : null
      );
      if (hit) {
        await db.query(
          `UPDATE sites SET lat = $2, lng = $3, geo_source = 'geocoded', updated_at = now()
            WHERE id = $1`, [got.id, hit.lat, hit.lng]
        );
        placed = 'geocoded';
      }
    } catch (e) {
      console.error(`could not reach the geocoder for new site ${got.id}: ${e.message}`);
    }

    const made = await db.one(
      `SELECT s.*, z.name AS zone FROM sites s
         LEFT JOIN zones z ON z.id = s.zone_id WHERE s.id = $1`, [got.id]
    );
    res.status(201).json({
      ...made,
      created: true,
      placed,
      // Said plainly because it decides whether a rep can be sent there: a
      // ZIP centre is a mile out and arrival will not detect itself.
      message: placed === 'geocoded'
        ? 'Added and placed at that address.'
        : 'Added. The address could not be looked up, so it sits at the centre of its '
          + 'ZIP code until the geocoder runs — a route there will be a mile out.',
    });
  }));

// --------------------------------------------------- wrong addresses --

// A rep says the listed address is wrong.
//
// visits:write, not sites:write: this is a rep reporting what they are
// looking at, not an edit to the practice. Nothing about the practice
// changes here — the flag is a message to a manager, who makes the call.
//
// Deliberately cheap to send. A rep standing outside a house at 4pm with one
// bar of signal will not fill in a form, so kind defaults to 'other' and
// every other field is optional; a bare POST is a valid report.
router.post('/sites/:id/address-flag', requireAuth, requirePermission('visits:write'),
  wrap(async (req, res) => {
    const siteId = Number(req.params.id);
    const site = await db.one('SELECT id, name, city FROM sites WHERE id = $1', [siteId]);
    if (!site) return res.status(404).json({ error: `No such ${W().office}.` });

    const b = req.body || {};
    const KINDS = ['not_here', 'wrong_suite', 'closed', 'someone_else', 'other'];
    const kind = KINDS.includes(b.kind) ? b.kind : 'other';
    const note = cleanText(b.note) || null;
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

    // Only a stop that belongs to the person reporting, so a mistyped id
    // cannot attach this to somebody else's day.
    let stopId = null;
    if (b.stop_id != null) {
      const own = await db.one(
        `SELECT ps.id FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
          WHERE ps.id = $1 AND p.user_id = $2`, [Number(b.stop_id), req.user.id]);
      stopId = own ? own.id : null;
    }

    const row = await db.one(
      `INSERT INTO site_address_flags
         (site_id, raised_by, stop_id, kind, note, lat, lng, accuracy_m)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [siteId, req.user.id, stopId, kind, note,
       num(b.lat), num(b.lng), num(b.accuracy_m)]
    );

    // After the insert: the report is filed whether or not anybody's phone
    // buzzes about it.
    const managers = await db.many(
      "SELECT id FROM users WHERE active AND role IN ('manager','owner')"
    ).catch(() => []);
    await notify.addressFlagged({
      managerIds: managers.map((m) => m.id),
      actorId: req.user.id,
      siteId,
      name: site.name,
      city: site.city,
      kind,
      note,
      who: req.user.name,
    }).catch(() => {});

    res.status(201).json(row);
  }));

// Everything ever reported about this practice's address, newest first.
router.get('/sites/:id/address-flags', requireAuth, requirePermission('sites:read'),
  wrap(async (req, res) => {
    const rows = await db.many(
      `SELECT f.*, u.name AS raised_by_name, r.name AS resolved_by_name
         FROM site_address_flags f
         LEFT JOIN users u ON u.id = f.raised_by
         LEFT JOIN users r ON r.id = f.resolved_by
        WHERE f.site_id = $1
        ORDER BY f.raised_at DESC, f.id DESC
        LIMIT 40`, [Number(req.params.id)]
    );
    res.json(rows);
  }));

// The manager's queue: every open report, oldest first, because an address
// nobody has looked at for a fortnight is the one costing drives.
router.get('/address-flags', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const rows = await db.many(
      `SELECT f.id, f.site_id, f.kind, f.note, f.raised_at, f.lat, f.lng,
              f.accuracy_m, u.name AS raised_by_name,
              s.name AS site_name, s.city, s.addr, s.zip,
              s.lat AS site_lat, s.lng AS site_lng, s.geo_source
         FROM site_address_flags f
         JOIN sites s ON s.id = f.site_id
         LEFT JOIN users u ON u.id = f.raised_by
        WHERE f.resolved_at IS NULL
        ORDER BY f.raised_at ASC, f.id ASC
        LIMIT 200`
    );
    // How far the rep was from where we have the practice. Worked out here
    // rather than stored, so it stays true after somebody corrects the
    // address — which is the whole point of the queue.
    res.json(rows.map((f) => ({
      ...f,
      meters_from_site: (f.lat != null && f.site_lat != null)
        ? Math.round(scoring.miles({ lat: f.lat, lng: f.lng },
                                   { lat: f.site_lat, lng: f.site_lng }) * 1609.34)
        : null,
    })));
  }));

// A manager closes one. The row stays; it gains a resolution.
router.post('/address-flags/:id/resolve', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const row = await db.one(
      `UPDATE site_address_flags
          SET resolved_at = now(), resolved_by = $2, resolution = $3
        WHERE id = $1 AND resolved_at IS NULL
        RETURNING *`,
      [Number(req.params.id), req.user.id, cleanText((req.body || {}).resolution) || null]
    );
    if (!row) return res.status(404).json({ error: 'No open report with that id.' });
    res.json(row);
  }));

router.post('/sites/:id/contacts', requireAuth, requirePermission('contacts:write'),
  wrap(async (req, res) => {
    const { name, role, phone, email, notes } = req.body || {};
    if (!String(name || '').trim()) {
      return res.status(400).json({ error: 'Give the contact a name.' });
    }
    const row = await db.one(
      `INSERT INTO site_contacts (site_id, name, role, phone, email, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [Number(req.params.id), String(name).trim(), role || null, phone || null,
       email || null, notes || null, req.user.id]
    );
    events.emit('contact.saved', {
      contact_id: row.id,
      site_id: row.site_id,
      user_id: req.user.id,
      role: row.role,
      // Which of the optional fields were actually filled in. A name on its
      // own is a note; a name with a role and a way to reach them is a
      // contact, and only the listener knows which it cares about.
      filled: ['role', 'phone', 'email', 'notes'].filter((k) => row[k]),
    });
    res.status(201).json(row);
  }));

// Editing and removing a contact, which until now could only be added. A
// coordinator who has moved on is actively misleading: a rep asks for her by
// name at the desk, which is the one thing the chip is there to prevent.
router.patch('/sites/:id/contacts/:cid', requireAuth, requirePermission('contacts:write'),
  wrap(async (req, res) => {
    const siteId = Number(req.params.id);
    const prior = await db.one(
      'SELECT * FROM site_contacts WHERE id = $1 AND site_id = $2',
      [Number(req.params.cid), siteId]
    );
    if (!prior) return res.status(404).json({ error: 'No such contact.' });

    let asked;
    try {
      asked = dataedit.readFields(dataedit.CONTACT_FIELDS, req.body);
    } catch (e) {
      if (!(e instanceof dataedit.BadInput)) throw e;
      return res.status(400).json(e.no_patient_details
        ? { error: e.message, no_patient_details: true } : { error: e.message });
    }
    const fields = dataedit.changedOnly(asked, prior);
    if (!Object.keys(fields).length) return res.json(prior);

    const row = await db.tx(async (client) => {
      const { sets, vals } = dataedit.assignments(fields, prior.id);
      const r = await client.query(
        `UPDATE site_contacts SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, vals);
      // One per practice. Two names both marked as the person every referral
      // goes through is the same as no name at all: the next caller has to
      // pick, which is the decision this field exists to have already made.
      if (fields.routes_referrals === true) {
        await client.query(
          `UPDATE site_contacts SET routes_referrals = false
            WHERE site_id = $1 AND id <> $2 AND routes_referrals`,
          [siteId, prior.id]
        );
      }
      await dataedit.record(client, {
        subject: 'contact', siteId, userId: req.user.id, fields, prior,
      });
      return r.rows[0];
    });
    res.json(row);
  }));

router.delete('/sites/:id/contacts/:cid', requireAuth, requirePermission('contacts:write'),
  wrap(async (req, res) => {
    const siteId = Number(req.params.id);
    const prior = await db.one(
      'SELECT * FROM site_contacts WHERE id = $1 AND site_id = $2',
      [Number(req.params.cid), siteId]
    );
    if (!prior) return res.status(404).json({ error: 'No such contact.' });
    await db.tx(async (client) => {
      await client.query('DELETE FROM site_contacts WHERE id = $1', [prior.id]);
      await dataedit.record(client, {
        subject: 'contact', siteId, userId: req.user.id,
        fields: { name: null }, prior: { name: prior.name },
      });
    });
    res.json({ removed: true });
  }));

// ------------------------------------------------------------ prescribers --
//
// The file decides who prescribes what and how much, and it is right about
// the volumes and wrong about the people: somebody who left, somebody at the
// wrong address, a name spelled off a claim form. Only the four fields a
// person in the office actually knows are editable — the claims figures and
// the therapy lines stay derived, because a hand-typed claim count is a guess
// wearing data's clothes.

/** Keep the four summary columns and the opportunity score honest. */
async function reflowSites(ids) {
  const list = [...new Set(ids.filter(Number.isInteger))];
  if (!list.length) return;
  await siteRollup.rollup(list);
  await opportunity.recompute(list);
}

router.patch('/providers/:id', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const prior = await db.one(
      `SELECT id, site_id, npi, name, credential, specialty, subspecialty,
              active, deactivated_by_hand, added_by_hand, edited_fields
         FROM providers WHERE id = $1`, [id]
    );
    if (!prior) return res.status(404).json({ error: `No such ${W().contact}.` });

    let asked = {};
    try {
      // `active` is handled apart from the name fields: it is not a correction
      // to a value, it is "this person is not here any more", and it has to
      // survive a re-import that still lists them.
      const body = req.body || {};
      const wantsActive = Object.prototype.hasOwnProperty.call(body, 'active');
      const named = Object.keys(dataedit.PROVIDER_FIELDS).some((k) =>
        Object.prototype.hasOwnProperty.call(body, k));
      if (named) asked = dataedit.readFields(dataedit.PROVIDER_FIELDS, body);
      if (wantsActive) asked.active = !!body.active;
      if (!Object.keys(asked).length) throw dataedit.bad('Nothing to change.');
    } catch (e) {
      if (!(e instanceof dataedit.BadInput)) throw e;
      return res.status(400).json(e.no_patient_details
        ? { error: e.message, no_patient_details: true } : { error: e.message });
    }

    const fields = dataedit.changedOnly(asked, prior);
    if (!Object.keys(fields).length) return res.json(prior);

    const row = await db.tx(async (client) => {
      const { sets, vals } = dataedit.assignments(fields, id);
      const owns = Object.keys(fields).filter((k) => dataedit.PROVIDER_FIELDS[k]);
      if (owns.length) {
        vals.push(owns);
        sets.push(`edited_fields = (
          SELECT array_agg(DISTINCT f) FROM unnest(edited_fields || $${vals.length}::text[]) f)`);
      }
      // Taking somebody off is a person's decision and the file does not get
      // to reverse it. Putting them back clears the flag, so the file is in
      // charge of them again.
      if ('active' in fields) {
        sets.push(`deactivated_by_hand = ${fields.active ? 'FALSE' : 'TRUE'}`);
      }
      // A corrected specialty changes whether they count towards the
      // practice's IG number, which feeds the tier and the opportunity score.
      // Derived the same way the importer derives it, from the same list.
      if ('specialty' in fields || 'subspecialty' in fields) {
        const spec = 'specialty' in fields ? fields.specialty : prior.specialty;
        const sub = 'subspecialty' in fields ? fields.subspecialty : prior.subspecialty;
        vals.push(isIgRelevant(spec, sub));
        sets.push(`is_ig_relevant = $${vals.length}`);
      }
      sets.push('updated_at = now()');
      const r = await client.query(
        `UPDATE providers SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, vals);
      await dataedit.record(client, {
        subject: 'provider', siteId: prior.site_id, providerId: id,
        userId: req.user.id, fields, prior,
      });
      return r.rows[0];
    });

    if ('active' in fields || 'specialty' in fields || 'subspecialty' in fields) {
      await reflowSites([prior.site_id]);
    }
    console.log(`provider ${id} corrected by ${req.user.email}: ${Object.keys(fields).join(', ')}`);
    res.json(row);
  }));

// A prescriber filed at the wrong practice. This is the correction with the
// most behind it: the volumes move with them, so the opportunity score, the
// tier inputs and the therapy chips on two practices all change.
router.post('/providers/:id/move', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const to = Number((req.body || {}).site_id);
    if (!Number.isInteger(to)) return res.status(400).json({ error: `Pick ${W().a_office} to move them to.` });

    const prior = await db.one('SELECT id, site_id, name FROM providers WHERE id = $1', [id]);
    if (!prior) return res.status(404).json({ error: `No such ${W().contact}.` });
    if (prior.site_id === to) return res.status(400).json({ error: 'They are already there.' });

    const dest = await db.one('SELECT id, name FROM sites WHERE id = $1', [to]);
    if (!dest) return res.status(404).json({ error: `No such ${W().office}.` });
    const from = await db.one('SELECT id, name FROM sites WHERE id = $1', [prior.site_id]);

    await db.tx(async (client) => {
      await client.query(
        // The move is itself a hand edit, or the next import files them back
        // at the address the file believes in.
        `UPDATE providers
            SET site_id = $2, added_by_hand = TRUE, updated_at = now(),
                edited_fields = (SELECT array_agg(DISTINCT f)
                                   FROM unnest(edited_fields || ARRAY['site_id']) f)
          WHERE id = $1`, [id, to]
      );
      // Logged against both practices, because a prescriber who vanished off
      // one of them is a question asked from whichever one you are looking at.
      for (const siteId of [prior.site_id, to]) {
        await dataedit.record(client, {
          subject: 'provider', siteId, providerId: id, userId: req.user.id,
          fields: { site_id: dest.name },
          prior: { site_id: from ? from.name : String(prior.site_id) },
        });
      }
    });

    await reflowSites([prior.site_id, to]);
    console.log(`provider ${id} moved to site ${to} by ${req.user.email}`);
    res.json({ moved: true, from: from && from.name, to: dest.name });
  }));

// A prescriber the pharmacy knows about who is not in the file at all.
router.post('/sites/:id/providers', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const siteId = Number(req.params.id);
    const site = await db.one('SELECT id FROM sites WHERE id = $1', [siteId]);
    if (!site) return res.status(404).json({ error: `No such ${W().office}.` });

    let fields;
    try {
      fields = dataedit.readFields(dataedit.PROVIDER_FIELDS, req.body);
      if (!fields.name) throw dataedit.bad(`${W().A_contact} needs a name.`);
    } catch (e) {
      if (!(e instanceof dataedit.BadInput)) throw e;
      return res.status(400).json(e.no_patient_details
        ? { error: e.message, no_patient_details: true } : { error: e.message });
    }

    // The NPI is the importer's match key and the column is unique, so a
    // hand-added prescriber needs one that cannot collide with a real one. A
    // real NPI is ten digits, so `local:` can never be mistaken for the file's
    // and the importer will never match it — which is the point: this row is
    // the pharmacy's, not the file's.
    const raw = String((req.body || {}).npi || '').replace(/\D/g, '');
    if (raw && raw.length !== 10) {
      return res.status(400).json({ error: 'An NPI is ten digits. Leave it blank if you do not have it.' });
    }
    const npi = raw || `local:${siteId}:${Date.now().toString(36)}`;
    if (raw) {
      const clash = await db.one(
        `SELECT p.id, p.name, s.name AS site FROM providers p
           JOIN sites s ON s.id = p.site_id WHERE p.npi = $1`, [raw]);
      if (clash) {
        return res.status(409).json({
          error: `That NPI is already ${clash.name} at ${clash.site}.`
            + ' Move them here instead of adding them twice.',
          provider_id: clash.id,
        });
      }
    }

    const row = await db.tx(async (client) => {
      const r = await client.query(
        `INSERT INTO providers (npi, site_id, name, credential, specialty, subspecialty,
                                is_ig_relevant, added_by_hand, edited_fields)
         VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,ARRAY['name'])
         RETURNING *`,
        [npi, siteId, fields.name, fields.credential || null,
         fields.specialty || null, fields.subspecialty || null,
         isIgRelevant(fields.specialty, fields.subspecialty)]
      );
      await dataedit.record(client, {
        subject: 'provider', siteId, providerId: r.rows[0].id, userId: req.user.id,
        fields: { name: fields.name }, prior: { name: null },
      });
      return r.rows[0];
    });

    await reflowSites([siteId]);
    console.log(`provider added to site ${siteId} by ${req.user.email}`);
    res.status(201).json(row);
  }));

router.get('/zones', requireAuth, wrap(async (req, res) => {
  res.json(await db.many(
    `SELECT z.id, z.name,
            (count(s.id) FILTER (WHERE s.active))::int AS sites,
            COALESCE(sum(s.n_ig) FILTER (WHERE s.active), 0)::int AS ig,
            (count(s.id) FILTER (WHERE s.active AND s.n_split > 0))::int AS winnable
     FROM zones z LEFT JOIN sites s ON s.zone_id = z.id
     GROUP BY z.id, z.name
     -- A zone with nothing in it is not a zone a person can pick, and every
     -- caller of this is a picker or a filter. Re-importing a list leaves the
     -- old zone rows behind — the zoning changed from clusters of ZIPs to
     -- counties, so a re-import strands thirteen of them — and the rows stay
     -- because day_plans point at them and a past route should keep saying
     -- which zone it was. They just do not belong in a dropdown.
     HAVING count(s.id) FILTER (WHERE s.active) > 0
     ORDER BY z.name`
  ));
}));

// ------------------------------------------------------------- day plans ---

async function loadPlan(planId) {
  const plan = await db.one(
    `SELECT p.*, z.name AS zone, cl.label AS cluster, u.name AS rep_name, u.id AS rep_id
     FROM day_plans p
     LEFT JOIN zones z ON z.id = p.zone_id
     LEFT JOIN clusters cl ON cl.id = p.cluster_id
     JOIN users u ON u.id = p.user_id WHERE p.id = $1`,
    [planId]
  );
  if (!plan) return null;
  const cfg = await scoringConfig();
  // The visit that settled each stop, for the one line a finished stop gets
  // on the route: how long the rep was inside, and whether that counted.
  // Read here rather than on the row because a stop can be attempted twice —
  // DISTINCT ON takes the last one, which is the one that stands.
  const stops = await db.many(
    `SELECT ps.id AS stop_id, ps.seq, ps.status, ps.skip_reason, ps.skip_note,
            ps.en_route_at, ps.arrived_at, ps.arrival_meters, ps.arrival_source,
            ps.anchor_at, ps.carried_over, ps.carried_from,
            v.duration_seconds AS visit_seconds,
            v.meters_from_site AS visit_meters,
            sub.*
     FROM plan_stops ps
     JOIN (${SITE_SELECT}) sub ON sub.id = ps.site_id
     LEFT JOIN LATERAL (
       SELECT duration_seconds, meters_from_site FROM visits
        WHERE stop_id = ps.id AND status = 'complete'
        ORDER BY ended_at DESC NULLS LAST, id DESC LIMIT 1
     ) v ON true
     WHERE ps.plan_id = $1 ORDER BY ps.seq`,
    [planId]
  );
  const base = await db.getSetting('base');
  // Where the rep set off from, if the phone said. Null on a day nobody
  // reported a position for, and everything falls back to the pharmacy.
  const start = plan.start_lat != null && plan.start_lng != null
    ? {
      lat: Number(plan.start_lat), lng: Number(plan.start_lng),
      at: plan.start_at, source: plan.start_source || 'phone',
    }
    : null;
  const arrival = await db.getSetting('arrival', {
    radius_meters: 150,
    auto_detect_geo_sources: ['geocoded', 'rep_confirmed', 'manual'],
    ping_seconds: 30,
  });
  // What makes a visit count, which is not the same number as the arrival
  // radius above: `arrival` is how close you have to be for the app to notice
  // you are there, `geofence` is how close you have to have been for the
  // visit to have happened. Two settings, two jobs.
  //
  // Anything keeping score reads the same `geofence` row and has to reach the
  // same verdict, since a rep whose row says Verified and whose total did not
  // move has no way to tell which of the two is lying. There is a test on
  // that agreement; it lives with whatever is keeping score, so that removing
  // that leaves nothing here to clean up.
  const geofence = await db.getSetting('geofence', { verified_meters: 250 });
  const fence = Number(geofence.verified_meters) || 250;
  const decorated = stops.map((s) => ({
    ...decorate(s, cfg),
    stop_id: s.stop_id, seq: s.seq, status: s.status,
    skip_reason: s.skip_reason, skip_note: s.skip_note,
    en_route_at: s.en_route_at, arrived_at: s.arrived_at,
    arrival_meters: s.arrival_meters, arrival_source: s.arrival_source,
    // An hour somebody agreed to, and whether this stop is here because an
    // earlier day did not get to it. Both are things the rep should see on
    // the row rather than find out at the door.
    // "14:00", not "14:00:00". A time column comes back with its seconds
    // and every screen that showed it had to trim them itself.
    anchor_at: s.anchor_at ? String(s.anchor_at).slice(0, 5) : null,
    carried_over: !!s.carried_over,
    carried_from: s.carried_from,
    // What a finished stop came to. Ten minutes inside the fence is what
    // makes a visit count, and a route of rows that all say "Logged" hides
    // the one that was four minutes in the car park.
    visit_minutes: s.visit_seconds == null
      ? null : Math.max(1, Math.round(Number(s.visit_seconds) / 60)),
    visit_verified: s.visit_seconds != null && Number(s.visit_seconds) >= 600
      && s.visit_meters != null && Number(s.visit_meters) <= fence,
    // whether the geofence can be trusted here, or the rep has to confirm by hand
    precise_location: (arrival.auto_detect_geo_sources || []).includes(s.geo_source),
  }));

  // An appointment is read fresh rather than copied onto the stop when the
  // route was built, so a time the caller moved this morning shows the rep the
  // new time rather than the one the schedule was generated with.
  const planDay = typeof plan.plan_date === 'string'
    ? plan.plan_date.slice(0, 10)
    : new Date(plan.plan_date).toISOString().slice(0, 10);
  const booked = await appts.onDate(planDay);
  for (const s of decorated) {
    const a = booked.get(s.id);
    if (a) s.appointment = a;
    // One field for "this stop has an hour attached to it", however it got
    // one. A caller's booking is read live from the calls table, so a time
    // moved this morning shows the new time; plan_stops.anchor_at is for an
    // hour fixed on the stop itself. The live booking wins where both
    // exist, for the same reason: it is the one somebody just changed.
    if (a && a.time) s.anchor_at = a.time;
  }

  // Legs measured from where the day actually began. The first one is the
  // only leg this changes, and it is the one that was wrong: a rep leaving
  // home had their drive to the first practice costed from the pharmacy.
  //
  // The day ends at the last stop. It used to be costed as a loop back to the
  // pharmacy, which added a drive nobody makes: a rep finishing in Dayton at
  // half four goes home from Dayton. `back` is null now and the totals are
  // what the rep will actually drive.
  const { legs, back, totalMiles, totalMinutes } =
    scoring.routeLegs(start || base, decorated);
  decorated.forEach((s, i) => { s.leg = legs[i]; });
  return {
    ...plan,
    base,
    start,
    arrival,
    stops: decorated,
    return_leg: back,
    total_miles: Math.round(totalMiles),
    total_minutes: totalMinutes,
    done: decorated.filter((s) => s.status === 'done').length,
    // the stop the rep is currently working, if any
    active_stop_id: (decorated.find((s) => s.status === 'in_encounter')
      || decorated.find((s) => s.status === 'arrived')
      || decorated.find((s) => s.status === 'en_route') || {}).stop_id || null,
    // the next thing to do once nothing is active
    next_stop_id: (decorated.find((s) => s.status === 'pending') || {}).stop_id || null,
  };
}

router.get('/plan', requireAuth, wrap(async (req, res) => {
  const date = req.query.date || todayIn();
  let userId = req.user.id;
  if (req.query.user_id && auth.can(req.user.role, 'plan:read:all')) {
    userId = Number(req.query.user_id);
  }
  const row = await db.one(
    'SELECT id FROM day_plans WHERE user_id = $1 AND plan_date = $2', [userId, date]
  );
  if (!row) return res.json({ plan: null, date, user_id: userId });
  res.json({ plan: await loadPlan(row.id), date, user_id: userId });
}));

// When somebody will next be near this practice.
//
// The question a caller has to answer on the phone, and until now could
// not: "when could a rep come?" had no better answer than picking a date
// out of the air, which is how a rep ends up driving forty minutes across
// the county for one appointment somebody promised.
//
// Days already routed to this practice's cluster, from tomorrow on. The
// practice does not have to be on any of those days — the point is that
// somebody is going to be in that part of town, so a stop there is nearly
// free. A day the practice is already on is marked, because booking an
// hour onto a visit that is already planned is the best answer of all.
router.get('/sites/:id/nearby-days', requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const site = await db.one(
    'SELECT id, cluster_id, lat, lng FROM sites WHERE id = $1', [id],
  );
  if (!site) return res.status(404).json({ error: 'No such site.' });
  const placed = site.lat != null && site.lng != null;
  if (!site.cluster_id && !placed) return res.json({ days: [], why: 'no cluster' });

  // A day counts as "in this cluster" two ways, and it has to be both.
  //
  // The plan's own cluster_id is the clean answer, and it is only there when
  // the day was built from a single-cluster rotation slot or picked by
  // cluster on Assign. A day built by hand, or from a slot covering two
  // clusters, has none — and a rep who is standing in Mason all Tuesday is
  // standing in Mason whether or not the row says so. Matching the stops as
  // well is what stops a caller being told there is nothing to offer while a
  // rep is booked into the same car park.
  const days = await db.many(
    `SELECT p.id AS plan_id, p.plan_date::text AS date, u.id AS rep_id, u.name AS rep,
            COALESCE(cl.label, (
              SELECT c2.label FROM plan_stops ps2
                JOIN sites s2 ON s2.id = ps2.site_id
                JOIN clusters c2 ON c2.id = s2.cluster_id
               WHERE ps2.plan_id = p.id AND s2.cluster_id = $2 LIMIT 1
            ), (
              -- A day that qualified only by being nearby belongs to some
              -- other group, and naming that group is the honest answer:
              -- "Dana is in Kenwood" is what a caller needs to say, not a
              -- blank where the place should be.
              SELECT c3.label FROM plan_stops ps3b
                JOIN sites s3b ON s3b.id = ps3b.site_id
                JOIN clusters c3 ON c3.id = s3b.cluster_id
               WHERE ps3b.plan_id = p.id
               ORDER BY c3.id LIMIT 1
            )) AS cluster,
            count(ps.id)::int AS stops,
            round(near.mi::numeric, 1) AS near_mi,
            EXISTS (SELECT 1 FROM plan_stops ps3
                     WHERE ps3.plan_id = p.id AND ps3.site_id = $1) AS already_on_it,
            array_remove(array_agg(to_char(ps.anchor_at, 'HH24:MI')), NULL) AS taken
       FROM day_plans p
       JOIN users u ON u.id = p.user_id AND u.active
       LEFT JOIN clusters cl ON cl.id = p.cluster_id
       -- How close the day's nearest stop actually comes to this practice.
       --
       -- Cluster membership is a hard partition, but the circles it draws
       -- overlap, and a rep working the group next door can be driving past
       -- the front door. Matching on cluster alone meant the caller was told
       -- there was nothing to offer while somebody was parked two streets
       -- away. This is the distance, so the caller can say it out loud.
       --
       -- Bounding box first so the index does the discarding and the
       -- trigonometry only runs on the handful left. The box is generous at
       -- the corners; the haversine beside it is what decides.
       LEFT JOIN LATERAL (
         SELECT MIN(2 * 3958.8 * asin(sqrt(
                  power(sin(radians(s5.lat::float8 - $3::float8) / 2), 2)
                  + cos(radians($3::float8)) * cos(radians(s5.lat::float8))
                    * power(sin(radians(s5.lng::float8 - $4::float8) / 2), 2)
                ))) AS mi
           FROM plan_stops ps5
           JOIN sites s5 ON s5.id = ps5.site_id
          WHERE ps5.plan_id = p.id
            AND s5.id <> $1
            AND s5.lat IS NOT NULL AND s5.lng IS NOT NULL
            AND s5.lat::float8 BETWEEN $3::float8 - ($5::float8 / 69.0) AND $3::float8 + ($5::float8 / 69.0)
            AND s5.lng::float8 BETWEEN $4::float8 - ($5::float8 / (69.0 * GREATEST(cos(radians($3::float8)), 0.01)))
                           AND $4::float8 + ($5::float8 / (69.0 * GREATEST(cos(radians($3::float8)), 0.01)))
            AND 2 * 3958.8 * asin(sqrt(
                  power(sin(radians(s5.lat::float8 - $3::float8) / 2), 2)
                  + cos(radians($3::float8)) * cos(radians(s5.lat::float8))
                    * power(sin(radians(s5.lng::float8 - $4::float8) / 2), 2)
                )) <= $5::float8
       ) near ON TRUE
       LEFT JOIN plan_stops ps ON ps.plan_id = p.id
      WHERE (p.cluster_id = $2
             OR EXISTS (SELECT 1 FROM plan_stops ps4
                          JOIN sites s4 ON s4.id = ps4.site_id
                         WHERE ps4.plan_id = p.id AND s4.cluster_id = $2)
             OR near.mi IS NOT NULL)
        AND p.plan_date > CURRENT_DATE
        AND p.plan_date <= CURRENT_DATE + 42
      GROUP BY p.id, p.plan_date, u.id, u.name, cl.label, near.mi
      ORDER BY p.plan_date
      LIMIT 12`,
    [id, site.cluster_id, site.lat, site.lng, NEARBY_MI],
  );

  // The hours a caller can offer.
  //
  // Not a free text box: a caller typing any time at all is how a practice
  // gets told "a rep will be with you at half four" on a day the rep is
  // eighty miles away by four. The rep leaves the pharmacy at half eight, so
  // the first slot a practice could realistically be given is nine, and the
  // last is four — the day has to end back at the pharmacy.
  //
  // Half-hourly, because a practice says "mid-morning" and means something
  // that fits in a half hour, and because fifteen-minute slots make a list
  // nobody can read on a phone.
  const FIRST = 9 * 60;
  const LAST = 16 * 60;
  const STEP = 30;
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:`
    + `${String(m % 60).padStart(2, '0')}`;

  res.json({
    days: days.map((d) => {
      // An hour already promised to another practice is not on offer. Only
      // the exact slot is taken rather than a window around it: two practices
      // in the same cluster are usually minutes apart, and blanking an hour
      // either side of every booking empties a day after three of them.
      const taken = new Set(d.taken || []);
      const slots = [];
      for (let m = FIRST; m <= LAST; m += STEP) {
        const t = hhmm(m);
        if (!taken.has(t)) slots.push(t);
      }
      return {
        date: d.date,
        rep_id: d.rep_id,
        rep: d.rep,
        cluster: d.cluster,
        // How close that day actually comes. Null when the day qualified on
        // cluster alone and no stop on it has coordinates — the day is still
        // worth offering, there is just no distance to quote.
        near_mi: d.near_mi == null ? null : Number(d.near_mi),
        stops: d.stops,
        already_on_it: d.already_on_it,
        taken: [...taken].sort(),
        slots,
      };
    }),
  });
}));

// What the last fortnight missed, and is therefore carrying.
//
// For the Assign screen, so a manager building next week can see what is
// owed before they build it. Nothing to press: the answer is worked out
// when it is asked and again when a route is built, so the two cannot
// disagree.
router.get('/carryover', requireAuth, requirePermission('plan:read:all'),
  wrap(async (req, res) => {
    const carrying = await carryover.list({ today: todayIn() });
    res.json({ carrying, look_back_days: carryover.LOOK_BACK_DAYS });
  }));

// Who has what, today and tomorrow.
//
// The dashboard's "Today" block was built from /api/plans, which answers a
// different question: it lists the routes that exist. So the one thing a
// manager needs to know before nine in the morning — is tomorrow covered, and
// by whom — could only be read as an absence, by noticing that somebody was
// not in a list. Nobody notices an absence.
//
// This returns a row per active rep per day, whether or not they have a
// route, so "Needs a route tomorrow" is a line on the screen rather than a
// gap in one.
//
// Tomorrow means the next working day, not the next date. On a Friday the
// question is about Monday; a dashboard that spent the weekend asking who
// was covering Saturday would be answered "nobody", correctly, every Friday
// afternoon.
router.get('/whohas', requireAuth, requirePermission('plan:read:all'),
  wrap(async (req, res) => {
    const today = todayIn();
    const next = await db.one(
      // Saturday and Sunday are not working days unless somebody has a route
      // on one, in which case it is plainly a working day for them.
      `WITH days AS (SELECT generate_series($1::date + 1, $1::date + 4, '1 day')::date AS d)
       SELECT min(d)::text AS d FROM days
        WHERE extract(isodow FROM d) < 6
           OR EXISTS (SELECT 1 FROM day_plans p WHERE p.plan_date = days.d)`,
      [today]
    );
    const tomorrow = (next && next.d) || today;

    const rows = await db.many(
      `SELECT u.id AS user_id, u.name, u.role, d.day::text AS plan_date,
              p.id AS plan_id,
              COALESCE(cl.label, z.name) AS area,
              cl.id AS cluster_id, z.id AS zone_id,
              count(ps.id)::int AS stops,
              (count(ps.id) FILTER (WHERE ps.status = 'done'))::int AS done,
              (count(ps.id) FILTER (WHERE ps.status = 'skipped'))::int AS skipped,
              (count(ps.id) FILTER (WHERE ps.anchor_at IS NOT NULL))::int AS booked,
              (count(ps.id) FILTER (WHERE ps.carried_over))::int AS carried,
              min(ps.arrived_at) AS first_arrival
         FROM users u
         CROSS JOIN (VALUES ($1::date), ($2::date)) AS d(day)
         LEFT JOIN day_plans p ON p.user_id = u.id AND p.plan_date = d.day
         LEFT JOIN clusters cl ON cl.id = p.cluster_id
         LEFT JOIN zones z ON z.id = p.zone_id
         LEFT JOIN plan_stops ps ON ps.plan_id = p.id
        WHERE u.active AND u.role = 'rep'
        GROUP BY u.id, u.name, u.role, d.day, p.id, cl.label, cl.id, z.id, z.name
        ORDER BY u.name, d.day`,
      [today, tomorrow]
    );

    const people = [];
    for (const r of rows) {
      let who = people.find((x) => x.user_id === r.user_id);
      if (!who) {
        who = { user_id: r.user_id, name: r.name, role: r.role, days: {} };
        people.push(who);
      }
      who.days[r.plan_date] = {
        plan_id: r.plan_id,
        area: r.area,
        cluster_id: r.cluster_id,
        zone_id: r.zone_id,
        stops: r.stops,
        done: r.done,
        skipped: r.skipped,
        booked: r.booked,
        carried: r.carried,
        // Having a route and having started it are different states, and the
        // difference is the whole of "is this going to plan".
        started: !!r.first_arrival,
      };
    }
    res.json({ today, tomorrow, people });
  }));

router.get('/plans', requireAuth, requirePermission('plan:read:all'), wrap(async (req, res) => {
  res.json(await db.many(
    `SELECT p.id, p.plan_date, z.name AS zone, u.id AS rep_id, u.name AS rep_name,
            count(ps.id)::int AS stops,
            (count(ps.id) FILTER (WHERE ps.status = 'done'))::int AS done
     FROM day_plans p
     JOIN users u ON u.id = p.user_id
     LEFT JOIN zones z ON z.id = p.zone_id
     LEFT JOIN plan_stops ps ON ps.plan_id = p.id
     WHERE p.plan_date >= current_date - 30
     GROUP BY p.id, p.plan_date, z.name, u.id, u.name
     ORDER BY p.plan_date DESC, u.name`
  ));
}));

// Build a day plan: take the highest-priority sites in a cluster — or a
// zone — and order them to cut driving. A rep may build their own; a
// manager may build for anyone.
//
// Cluster or zone, and the difference matters. A zone is a fortnight of
// work cut along county lines, which is why a day built from one could hold
// two practices forty minutes apart and still call itself one territory,
// and why a caller could not tell an office which day a rep would be
// nearby. A cluster is the handful of practices you would park once and
// walk. Give a cluster and the day is a cluster's day; give a zone and
// nothing about the old behaviour changes.
router.post('/plan', requireAuth, wrap(async (req, res) => {
  const { zone, cluster, stops = 8, date, user_id } = req.body || {};
  const planDate = date || todayIn();

  let targetUser = req.user.id;
  if (user_id && Number(user_id) !== req.user.id) {
    if (!auth.can(req.user.role, 'plan:write')) {
      return res.status(403).json({ error: 'Only a manager can build a route for someone else.' });
    }
    targetUser = Number(user_id);
  }
  if (!auth.can(req.user.role, 'plan:write') && !auth.can(req.user.role, 'plan:read:own')) {
    return res.status(403).json({ error: 'Your role cannot build routes.' });
  }

  const n = Math.max(1, Math.min(20, Number(stops) || 8));
  const all = await listSites();

  // Appointments a caller booked for this date. They are commitments, not
  // candidates: they go on the day whatever the score says, before anything is
  // picked, and they are kept even at a practice outside the chosen zone —
  // somebody agreed to be there. See src/appointments.js.
  const booked = await appts.onDate(planDate);
  const byId = new Map(all.map((s) => [s.id, s]));
  const keeping = [];
  for (const [siteId, a] of booked) {
    const s = byId.get(siteId);
    if (s) keeping.push({ ...s, appointment: a });
  }
  const bookedIds = new Set(keeping.map((s) => s.id));

  // Practices already on somebody's route, any rep, from today on. A stop
  // somebody has planned counts as a visit on its date, so the same six
  // practices do not come out top of every route built this week. The day
  // being rebuilt is left out: its own stops are about to be replaced.
  //
  // Read inside the same transaction as the write, under a lock on the day.
  // Reading first and writing second leaves a window two builds can both
  // pass through — and they do: two managers, or one manager double-tapping
  // Assign, produced two routes with five of the same practices on them.
  const base = await db.getSetting('base');
  const zoneRow = zone ? await db.one('SELECT id FROM zones WHERE name = $1', [zone]) : null;
  // By id or by label, because the Assign screen has the id and a caller
  // booking a slot has the words off the practice record.
  //
  // Labels are not unique and cannot be made so: they are generated from
  // the nearest town, two clusters in the same town get the same words, and
  // a cluster pinned by a scheduled day can keep a label a rebuild has
  // since given to another. So an ambiguous label is refused rather than
  // resolved by picking the first — sending a rep to the wrong half of a
  // town is a wasted day, and it would look like the route builder being
  // stupid rather than the name being ambiguous.
  const clusterRows = cluster
    ? await db.many(
      `SELECT id, label FROM clusters
        WHERE active AND (($1 ~ '^[0-9]+$' AND id = $1::int) OR label = $1)
        ORDER BY id`, [String(cluster)])
    : [];
  if (cluster && !clusterRows.length) {
    return res.status(400).json({ error: 'No such cluster.' });
  }
  if (clusterRows.length > 1) {
    return res.status(400).json({
      error: `More than one cluster is called "${clusterRows[0].label}". `
        + 'Pick it by number instead.',
      cluster_ids: clusterRows.map((c) => c.id),
    });
  }
  const clusterRow = clusterRows[0] || null;
  const takenElsewhere = [];
  let rebuilt = false;
  let ordered = [];

  const built = await db.tx(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`plan:${planDate}`]);

    const { rows: mine } = await client.query(
      'SELECT id, created_by FROM day_plans WHERE user_id = $1 AND plan_date = $2',
      [targetUser, planDate]
    );

    // Whose day it is gets decided before anything is picked.
    //
    // This check used to sit beside the write, after candidate selection — so
    // a rep rebuilding a day their manager had set up was told "nothing in
    // that zone can be visited today" whenever the zone happened to be empty,
    // instead of "your manager set this day up". Two different answers to two
    // different questions, and the wrong one came out first. Who owns the day
    // is knowable from the day alone, so it is answered from the day alone.
    if (mine.length && !auth.can(req.user.role, 'plan:write')) {
      const owner = mine[0].created_by;
      throw Object.assign(
        new Error(owner && owner !== req.user.id
          ? 'Your manager set this day up. Skip a stop if you need to, '
            + 'but the route itself is theirs to change.'
          : 'This day is already built. Skip a stop if you need to, or ask '
            + 'your manager to change the route.'),
        { status: 409 }
      );
    }
    const { rows: plannedRows } = await client.query(
      `SELECT ps.site_id, p.id AS plan_id, p.plan_date::text AS date, u.name AS rep
         FROM plan_stops ps
         JOIN day_plans p ON p.id = ps.plan_id
         JOIN users u ON u.id = p.user_id
        WHERE ps.status = 'pending' AND p.plan_date >= $1::date AND u.active
          AND NOT (p.id = ANY($2::int[]))
        ORDER BY p.plan_date`,
      [todayIn(), mine.length ? [mine[0].id] : [0]]
    );
    const planned = new Map();
    for (const r of plannedRows) if (!planned.has(r.site_id)) planned.set(r.site_id, r);

    // Practices a manager flagged "priority next time" when the lead did not
    // fit the day being routed. The flag exists so nobody has to remember:
    // the next route built for that zone picks it up ahead of a
    // better-scoring practice, which is the whole point of having said so.
    const { rows: priRows } = await client.query(
      "SELECT site_id FROM lead_actions WHERE action = 'priority' AND closed_at IS NULL"
    );
    const priority = new Set(priRows.map((r) => r.site_id));

    // And the practices a recent day missed, which go first for the same
    // reason a flagged one does: a rep drove past that door and it counted
    // for nothing. Worked out rather than stored — see src/carryover.js for
    // why there is no row to write. The manager's flag and this are two
    // sources of one priority, not two priorities.
    const carrying = await carryover.pending({ today: todayIn(), client });
    for (const id of carrying.keys()) priority.add(id);

    const room = Math.max(0, n - keeping.length);
    // The cluster narrows it where there is one; otherwise the zone does.
    //
    // With neither, this used to take the best eight practices in the whole
    // book, which produced a day across every county: 150 miles and five and
    // a quarter hours of driving for eight conversations. The screens always
    // send one, so it only happened to somebody calling the API directly —
    // but "the API let you build a day nobody could drive" is not a defence.
    //
    // So with neither, pick the cluster worth the most today and say which
    // one in the response. That is also the right default for a rep pressing
    // Rebuild: the best part of town, not the first in a dropdown.
    let area = clusterRow;
    if (!area && !zone) {
      const byCluster = new Map();
      for (const site of all) {
        if (site.cluster_id == null) continue;
        if (!rules.visitableOn(site, planDate, null).ok) continue;
        const was = byCluster.get(site.cluster_id) || 0;
        byCluster.set(site.cluster_id, was + (Number(site.score) || 0));
      }
      const best = [...byCluster.entries()].sort((a, b) => b[1] - a[1])[0];
      if (best) {
        const row = await client.query(
          'SELECT id, label FROM clusters WHERE id = $1 AND active', [best[0]]);
        if (row.rows[0]) area = row.rows[0];
      }
    }
    const chosenArea = area && !clusterRow ? area : null;
    const inArea = area
      ? all.filter((s) => Number(s.cluster_id) === Number(area.id))
      : (zone ? all.filter((s) => s.zone === zone) : all);
    const fill = inArea
      .filter((s) => !bookedIds.has(s.id))
      // "Does not see reps" is never a stop; "appointment only" is not a stop
      // without one; and a day the prescriber is not in reaches the front desk.
      .filter((s) => rules.visitableOn(s, planDate, null).ok)
      .filter((s) => {
        const p = planned.get(s.id);
        if (!p) return true;
        takenElsewhere.push({
          id: s.id, name: s.name, date: String(p.date).slice(0, 10), rep: p.rep,
        });
        return false;
      })
      .sort((x, y) => (priority.has(y.id) ? 1 : 0) - (priority.has(x.id) ? 1 : 0)
        || y.score - x.score)
      .slice(0, room);

    const pool = [...keeping, ...fill];
    if (!pool.length) return { empty: true, inAreaCount: inArea.length };

    // Ordered around the appointments, which are fixed in time, rather than
    // purely by what is geographically tidy.
    // Open-ended: the day finishes at the last practice. See routeplan.OPEN.
    ordered = rules.orderAround(base, pool, (s) => s.appointment, { endAt: scoring.OPEN });

    // --- and the write, under the same lock ---------------------------------
    const existing = await client.query(
      'SELECT id, created_by FROM day_plans WHERE user_id = $1 AND plan_date = $2',
      [targetUser, planDate]
    );
    let id;
    if (existing.rows.length) {
      id = existing.rows[0].id;
      // A day that already exists is not the rep's to throw away — that is the
      // whole point of scheduling ahead. Individual stops can still be
      // skipped. The 409 for that is raised at the top of this transaction,
      // before any candidate is picked; see there for why.
      //
      // Narrowing what a rep may do is a deliberate exception to the rule
      // about not changing role permissions, agreed on 20 Nov. The roles
      // table is untouched: what changed is that plan:read:own no longer
      // carries the right to replace a day that exists. A rep whose day is
      // empty can still build one, because that takes nothing from anybody.
      await client.query('DELETE FROM plan_stops WHERE plan_id = $1', [id]);
      await client.query(
        `UPDATE day_plans SET zone_id = $2, cluster_id = $3, created_by = $4
          WHERE id = $1`,
        [id, zoneRow ? zoneRow.id : null, area ? area.id : null, req.user.id]);
      rebuilt = true;
    } else {
      const ins = await client.query(
        `INSERT INTO day_plans (user_id, plan_date, zone_id, cluster_id, created_by)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [targetUser, planDate, zoneRow ? zoneRow.id : null,
         area ? area.id : null, req.user.id]
      );
      id = ins.rows[0].id;
    }
    // Which of these are here because an earlier day missed them, and when.
    for (let i = 0; i < ordered.length; i++) {
      const carried = carrying.get(ordered[i].id);
      const from = carried ? carried.missed_on : null;
      await client.query(
        `INSERT INTO plan_stops (plan_id, site_id, seq, carried_over, carried_from)
         VALUES ($1,$2,$3,$4,$5)`,
        [id, ordered[i].id, i + 1, !!from, from]
      );
    }
    // The flag has done its job. Left set, a priority practice would push
    // itself to the front of every route built for that zone for ever.
    const landed = ordered.map((x) => x.id).filter((x) => priority.has(x));
    if (landed.length) {
      await client.query(
        `UPDATE lead_actions SET closed_at = now()
          WHERE action = 'priority' AND closed_at IS NULL AND site_id = ANY($1::int[])`,
        [landed]
      );
    }
    return { planId: id, chosenArea };
  });

  if (built.empty) {
    // Why it is empty matters more than that it is. "Everything here is
    // already on somebody else's route" and "nothing here can be visited at
    // all" want completely different things from a manager, and the old
    // message only ever described the second.
    if (takenElsewhere.length) {
      const first = takenElsewhere[0];
      return res.status(400).json({
        error: `Everything ${zone ? `in ${zone}` : 'available'} is already on a route — `
          + `${takenElsewhere.length} ${W().office}${takenElsewhere.length === 1 ? '' : 's'}, `
          + `starting with ${first.name} on ${first.date}`
          + `${first.rep ? ` (${first.rep})` : ''}. Pick another zone or another day.`,
        already_planned: takenElsewhere.slice(0, 20),
      });
    }
    // "Nothing can be visited today" and "there is nothing here at all" are
    // different problems with different answers, and conflating them sent
    // people to the Calling tab to look for practices that do not exist.
    // Zones outlive their contents: the list moved to counties and the older
    // zones are still rows, with every practice long since reassigned.
    if (zone && !built.inAreaCount) {
      return res.status(400).json({
        error: `There are no active ${W().offices} in ${zone}. `
          + 'It may be an old zone that has since been split up — pick another one.',
        zone_empty: true,
      });
    }
    return res.status(400).json({
      error: zone
        ? `Nothing in that zone can be visited on this date. ${W().Offices} that only see reps by appointment, or whose ${W().contact} is in on other days, are held back — check the Calling tab.`
        : 'No active sites can be visited on this date.',
    });
  }

  const planId = built.planId;

  const plan = await loadPlan(planId);
  // Tell the rep. A route built for somebody is only useful if they know it
  // is there — and nothing said so before, so a rep who did not happen to
  // open the app early simply did not find out.
  // Built for the first time, or built again over a day they had already
  // seen. The second one is the notice that was missing: a rep who looked at
  // Tuesday on Sunday has a different Tuesday now.
  if (rebuilt) {
    await notify.dayChanged({
      userId: targetUser, actorId: req.user.id, date: planDate, what: 'rebuilt',
    });
  } else {
    await notify.routeAssigned({
      userId: targetUser,
      actorId: req.user.id,
      date: planDate,
      zone: plan && plan.zone,
      stops: plan && plan.stops ? plan.stops.length : ordered.length,
    });
  }
  res.status(201).json({
    plan,
    // Named, not silently dropped: a short route because the rest of the zone
    // is on somebody else's Thursday is a different thing from a short route
    // because the zone is empty.
    already_planned: takenElsewhere.slice(0, 20),
    // Said out loud when the caller gave neither a cluster nor a zone and
    // one was picked for them. A day that quietly chose its own territory
    // is a day somebody will be surprised by.
    chose_cluster: built.chosenArea
      ? { id: built.chosenArea.id, label: built.chosenArea.label } : null,
  });
}));

// The rep says they are done for the day.
//
// There is no drive back to the pharmacy any more, so nothing else marks the
// end of a day. "The last stop is done" is not the same thing — a rep may
// skip the last two, or call it at three because the weather turned — and a
// manager looking at yesterday could not tell a finished day from an
// abandoned one.
//
// It is also the one moment in this app where somebody has finished a full
// day of driving and knocking on doors, and the app has something to say
// about it. Four or five practices in Dayton in February is a hard day's work.
//
// Idempotent: tapping it twice keeps the first time. Nothing is closed off by
// it — a stop can still be logged afterwards, because a rep who remembers
// something in the car park should be able to put it in, and the day being
// marked done is not a reason to lose the visit.
router.post('/plan/:id/end', requireAuth, requirePermission('visits:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const plan = await db.one(
      'SELECT id, user_id, plan_date::text AS plan_date, ended_at FROM day_plans WHERE id = $1',
      [id]
    );
    if (!plan) return res.status(404).json({ error: 'No such day.' });
    // Their own day, or a manager closing one off on somebody's behalf.
    if (plan.user_id !== req.user.id && !auth.can(req.user.role, 'plan:write')) {
      return res.status(403).json({ error: 'That is not your day.' });
    }

    const b = req.body || {};
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const row = await db.one(
      `UPDATE day_plans
          SET ended_at = COALESCE(ended_at, now()),
              ended_lat = COALESCE(ended_lat, $2),
              ended_lng = COALESCE(ended_lng, $3)
        WHERE id = $1
        RETURNING id, ended_at, (ended_at IS NOT NULL) AS ended`,
      [id, num(b.lat), num(b.lng)]
    );

    const counts = await db.one(
      `SELECT count(*)::int AS stops,
              (count(*) FILTER (WHERE status = 'done'))::int AS done,
              (count(*) FILTER (WHERE status = 'skipped'))::int AS skipped
         FROM plan_stops WHERE plan_id = $1`, [id]
    );

    // First name only. "Thank you, Sam" reads like a person; the full name
    // reads like a letter from payroll.
    const first = String(req.user.name || '').trim().split(/\s+/)[0] || 'there';
    res.json({
      ...row,
      ...counts,
      already_ended: !!plan.ended_at,
      name: first,
      message: `Thank you so much for your hard work today, ${first}. `
        + 'You are truly an integral part of our team and we appreciate '
        + 'everything you do.',
    });
  }));

router.post('/plan/:id/stops', requireAuth, wrap(async (req, res) => {
  const planId = Number(req.params.id);
  const plan = await db.one('SELECT * FROM day_plans WHERE id = $1', [planId]);
  if (!plan) return res.status(404).json({ error: 'No such plan.' });
  if (plan.user_id !== req.user.id && !auth.can(req.user.role, 'plan:write')) {
    return res.status(403).json({ error: 'That is not your route.' });
  }
  const siteId = Number(req.body && req.body.site_id);
  if (!siteId) return res.status(400).json({ error: 'Which site?' });
  const max = await db.one('SELECT COALESCE(max(seq),0) AS m FROM plan_stops WHERE plan_id = $1', [planId]);
  const ins = await db.query(
    `INSERT INTO plan_stops (plan_id, site_id, seq) VALUES ($1,$2,$3)
     ON CONFLICT (plan_id, site_id) DO NOTHING`,
    [planId, siteId, Number(max.m) + 1]
  );
  // A stop added to a route somebody is already driving is the notice that
  // matters most, because they may be halfway through the day.
  if (ins.rowCount) {
    await notify.stopsAdded({
      userId: plan.user_id,
      actorId: req.user.id,
      date: planDayOf(plan),
      added: 1,
    });
  }
  res.json({ plan: await loadPlan(planId) });
}));

/**
 * Put a named set of practices on somebody's day.
 *
 * POST /api/plan ahead of this builds a day by picking practices itself; this
 * takes the ones it is given. That is what the Map needs: a manager looks at a
 * cluster of practices nobody has been to, and the decision they want to make
 * from there is "give that patch to Sam on Thursday" — not "build Sam a day
 * and hope it chooses these".
 *
 * Appends by default rather than replacing, because a cluster is usually part
 * of a day rather than the whole of it. A day somebody has already started is
 * never rewritten, the same rule as everywhere else.
 */
router.post('/plan/by-sites', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const b = req.body || {};
    const userId = Number(b.user_id);
    const date = isDateString(b.date) ? b.date : null;
    const ids = Array.isArray(b.site_ids)
      ? [...new Set(b.site_ids.map(Number).filter(Number.isInteger))] : [];
    if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Who is this for?' });
    if (!date) return res.status(400).json({ error: 'That is not a date.' });
    if (!ids.length) return res.status(400).json({ error: `Pick at least one ${W().office}.` });
    if (ids.length > 40) {
      return res.status(400).json({ error: 'That is more than a day. Try 40 or fewer.' });
    }
    if (date < todayIn()) {
      // A day that has gone cannot be planned: the plan would be a statement
      // about a day that already happened. Same rule as the route screens.
      return res.status(400).json({ error: 'That day has already gone.' });
    }

    const who = await db.one('SELECT id, name, role, active FROM users WHERE id = $1', [userId]);
    if (!who || !who.active) return res.status(400).json({ error: 'No such person.' });
    if (!auth.can(who.role, 'plan:read:own') && !auth.can(who.role, 'plan:write')) {
      return res.status(400).json({ error: `${who.name} does not run routes.` });
    }

    // Practices that cannot be visited are dropped rather than quietly
    // routed: a practice that said it does not see reps, or whose address a
    // caller has contradicted, is a wasted stop with a known answer.
    const usable = await db.many(
      `SELECT id, name FROM sites
        WHERE id = ANY($1::int[]) AND active
          AND NOT do_not_call AND visit_policy <> 'no_reps'
          AND addr_suspect_at IS NULL AND lat IS NOT NULL`,
      [ids],
    );
    if (!usable.length) {
      return res.status(400).json({ error: 'None of those can be visited right now.' });
    }

    const out = await db.tx(async (c) => {
      const existing = await c.query(
        `SELECT p.id, count(ps.id) FILTER (WHERE ps.status <> 'pending')::int AS started
           FROM day_plans p LEFT JOIN plan_stops ps ON ps.plan_id = p.id
          WHERE p.user_id = $1 AND p.plan_date = $2
          GROUP BY p.id`,
        [userId, date],
      );
      let planId;
      if (existing.rows.length) {
        planId = existing.rows[0].id;
        if (b.append === false) {
          if (existing.rows[0].started > 0) {
            throw Object.assign(
              new Error(`${who.name} has already started that day, so it cannot be replaced.`),
              { status: 409 },
            );
          }
          await c.query('DELETE FROM plan_stops WHERE plan_id = $1', [planId]);
        }
      } else {
        const ins = await c.query(
          `INSERT INTO day_plans (user_id, plan_date, created_by)
           VALUES ($1, $2, $3) RETURNING id`,
          [userId, date, req.user.id],
        );
        planId = ins.rows[0].id;
      }
      const max = await c.query(
        'SELECT COALESCE(max(seq), 0) AS m FROM plan_stops WHERE plan_id = $1', [planId],
      );
      let seq = Number(max.rows[0].m);
      let added = 0;
      for (const s of usable) {
        seq += 1;
        const r = await c.query(
          `INSERT INTO plan_stops (plan_id, site_id, seq) VALUES ($1,$2,$3)
           ON CONFLICT (plan_id, site_id) DO NOTHING`,
          [planId, s.id, seq],
        );
        if (r.rowCount) added += 1; else seq -= 1;
      }
      return { planId, added };
    });

    if (out.added) {
      await notify.stopsAdded({
        userId, actorId: req.user.id, date, added: out.added,
      });
    }
    res.json({
      plan: await loadPlan(out.planId),
      added: out.added,
      skipped: ids.length - usable.length,
    });
  }));

router.patch('/plan/stops/:stopId', requireAuth, wrap(async (req, res) => {
  const stop = await db.one(
    `SELECT ps.*, p.user_id FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
     WHERE ps.id = $1`, [Number(req.params.stopId)]
  );
  if (!stop) return res.status(404).json({ error: 'No such stop.' });
  if (stop.user_id !== req.user.id && !auth.can(req.user.role, 'plan:write')) {
    return res.status(403).json({ error: 'That is not your route.' });
  }
  const b = req.body || {};
  const status = String(b.status || '');
  if (!['pending', 'done', 'skipped'].includes(status)) {
    return res.status(400).json({ error: 'Status must be pending, done or skipped.' });
  }

  // A skip has to say why.
  //
  // Before this the app knew somebody did not go in and nothing else, so an
  // office that was shut, a street with nowhere to park and a practice that
  // asked the rep to leave were all the same grey stop. They want three
  // different answers, and the last one is worth hearing about the same day.
  let reason = null;
  let note = null;
  if (status === 'skipped') {
    reason = String(b.skip_reason || '').trim();
    if (!reason) {
      return res.status(400).json({
        error: `Say why it was skipped: ${Object.keys(SKIP_REASONS).join(', ')}.`,
      });
    }
    if (!SKIP_REASONS[reason]) {
      return res.status(400).json({
        error: `"${reason}" is not one of: ${Object.keys(SKIP_REASONS).join(', ')}.`,
      });
    }
    note = typeof b.skip_note === 'string' ? b.skip_note.trim() : '';
    // "Other" with nothing after it is the same as no reason at all.
    if (reason === 'other' && !note) {
      return res.status(400).json({ error: 'Say in a few words what happened.' });
    }
    note = note || null;
  }

  // A stop that is pending again, or that the rep went to after all, must not
  // carry last week's excuse: the reason belongs to the skip, not the stop.
  await db.query(
    'UPDATE plan_stops SET status = $2, skip_reason = $3, skip_note = $4 WHERE id = $1',
    [stop.id, status, reason, note]
  );
  if (status === 'skipped') {
    events.emit('stop.skipped', {
      stop_id: stop.id,
      plan_id: stop.plan_id,
      user_id: stop.user_id,
      site_id: stop.site_id,
      reason,
      note,
    });
  }
  const closed = await closeIfDone(db, stop.plan_id);
  if (closed) events.emit('plan.closed', closed);
  res.json({ plan: await loadPlan(stop.plan_id) });
}));

// --------------------------------------------------- editing a built route ---
//
// A built route was all-or-nothing: accept it or rebuild the whole day. In
// practice a manager wants to change one thing — drop the practice that rang
// to say they are shut, add the one that asked for somebody this week, move a
// stop because the rep is passing it anyway. Rebuilding for that throws away
// every other decision already made about the day.
//
// Three rules hold across all of it:
//
//   History is not editable.   A stop the rep has set off for, arrived at,
//                              done or skipped stays where it is and in the
//                              order it happened. Only pending stops move.
//   The rep is told.           Their day is changing underneath them, possibly
//                              while they are driving it.
//   One edit at a time.        Every write takes the same lock the route build
//                              takes, so two managers on the same route cannot
//                              interleave a reorder with a removal.
//
// Editing is a manager's job, not the rep's, even on the rep's own route. A
// rep who is not going to a practice skips it and says why, which is how the
// app learns that an office keeps being shut or that somebody was asked to
// leave. Letting them delete the stop instead would be the same action with
// the reason thrown away — and the order they were given is now the shortest
// one there is, so rearranging it on the road only adds miles.

// A plan's date as YYYY-MM-DD.
//
// pg hands back a Date for a date column, and String(aDate) is
// "Sat Nov 16 2026 …", so slicing ten characters off it gives "Sat Nov 16".
// That is not a date anything else in this app recognises: as a notification
// link it sends the rep to an empty day, and as a key into the appointments
// map it finds nothing, which would quietly re-order a day straight through
// its bookings.
function planDayOf(plan) {
  const d = plan && plan.plan_date;
  if (!d) return null;
  return typeof d === 'string' ? d.slice(0, 10) : new Date(d).toISOString().slice(0, 10);
}

// The stops on this plan that may still be rearranged, and the ones that may
// not. Order matters: settled stops keep the sequence they actually happened
// in, and pending ones follow.
function splitSettled(stops) {
  const settled = stops.filter((s) => s.status !== 'pending');
  const pending = stops.filter((s) => s.status === 'pending');
  return { settled, pending };
}

// Rewrite seq so it is 1..n with no gaps, in the order given.
async function writeOrder(client, planId, stopIds) {
  for (let i = 0; i < stopIds.length; i++) {
    await client.query('UPDATE plan_stops SET seq = $3 WHERE id = $1 AND plan_id = $2',
      [stopIds[i], planId, i + 1]);
  }
}

// The plan row, or an error to send back.
async function editablePlan(req, planId) {
  const plan = await db.one(
    `SELECT p.*, u.name AS rep_name, u.active AS rep_active
     FROM day_plans p JOIN users u ON u.id = p.user_id WHERE p.id = $1`, [planId]
  );
  if (!plan) return { error: { code: 404, msg: 'No such route.' } };
  if (!auth.can(req.user.role, 'plan:write')) {
    return {
      error: {
        code: 403,
        msg: 'Only a manager can change a built route. Skip the stop and say why instead.',
      },
    };
  }
  return { plan };
}

router.delete('/plan/stops/:stopId', requireAuth, wrap(async (req, res) => {
  const stopId = Number(req.params.stopId);
  const stop = await db.one(
    `SELECT ps.id, ps.plan_id, ps.status, ps.site_id, s.name AS site_name
     FROM plan_stops ps JOIN sites s ON s.id = ps.site_id WHERE ps.id = $1`, [stopId]
  );
  if (!stop) return res.status(404).json({ error: 'No such stop.' });
  const { plan, error } = await editablePlan(req, stop.plan_id);
  if (error) return res.status(error.code).json({ error: error.msg });

  // A stop the rep has already been to is a record of what happened, not a
  // line on a list. Taking it off would lose the visit it is attached to.
  if (stop.status !== 'pending') {
    return res.status(409).json({
      error: 'That stop has already been started — skip it instead of removing it.',
      status: stop.status,
    });
  }

  const planDay = planDayOf(plan);
  await db.tx(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`planedit:${plan.id}`]);
    const gone = await client.query(
      "DELETE FROM plan_stops WHERE id = $1 AND status = 'pending'", [stopId]
    );
    if (!gone.rowCount) return;                    // somebody got there first
    const left = await client.query(
      'SELECT id FROM plan_stops WHERE plan_id = $1 ORDER BY seq', [plan.id]
    );
    await writeOrder(client, plan.id, left.rows.map((r) => r.id));
  });

  if (plan.user_id !== req.user.id && plan.rep_active) {
    await notify.dayChanged({
      userId: plan.user_id, actorId: req.user.id, date: planDay, what: 'edited',
    });
  }
  res.json({ plan: await loadPlan(plan.id), removed: stop.site_name });
}));

/**
 * Put the pending stops in a given order.
 *
 * The body carries stop ids. Anything already started is ignored and stays
 * where it is; anything missing from the list keeps its place relative to the
 * rest, so a half-sent list cannot silently drop stops off somebody's day.
 */
router.put('/plan/:id/order', requireAuth, wrap(async (req, res) => {
  const planId = Number(req.params.id);
  const { plan, error } = await editablePlan(req, planId);
  if (error) return res.status(error.code).json({ error: error.msg });

  const wanted = Array.isArray(req.body && req.body.stop_ids)
    ? req.body.stop_ids.map(Number).filter(Boolean) : null;
  if (!wanted) return res.status(400).json({ error: 'Send stop_ids, in the order you want them.' });

  const planDay = planDayOf(plan);
  let changed = false;
  let mismatched = false;
  await db.tx(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`planedit:${planId}`]);
    const rows = (await client.query(
      'SELECT id, status FROM plan_stops WHERE plan_id = $1 ORDER BY seq', [planId]
    )).rows;
    const { settled, pending } = splitSettled(rows);
    const byId = new Map(pending.map((s) => [s.id, s]));
    const ordered = [];
    for (const id of wanted) {
      if (byId.has(id)) { ordered.push(id); byId.delete(id); }
    }
    // Not one id belongs to this route. Ignoring the lot and answering "fine"
    // would hide a client sending the wrong plan's stops, which looks to a
    // manager like a reorder that silently did nothing.
    if (pending.length && !ordered.length) {
      mismatched = true;
      return;
    }
    // Pending stops the caller did not mention keep their old relative order,
    // on the end.
    for (const s of pending) if (byId.has(s.id)) ordered.push(s.id);
    const final = settled.map((s) => s.id).concat(ordered);
    changed = final.join(',') !== rows.map((r) => r.id).join(',');
    if (changed) await writeOrder(client, planId, final);
  });
  if (mismatched) {
    return res.status(400).json({ error: 'None of those stops are on this route.' });
  }

  if (changed && plan.user_id !== req.user.id && plan.rep_active) {
    await notify.dayChanged({
      userId: plan.user_id, actorId: req.user.id, date: planDay, what: 'edited',
    });
  }
  res.json({ plan: await loadPlan(planId), changed });
}));

/**
 * Put the pending stops back into the shortest order.
 *
 * The same solver the route build uses, run over whatever the day now holds
 * after a manager has added and removed things by hand. Stops already visited
 * stay at the front in the order they happened; the rest are reordered from
 * wherever the rep is now — the last settled stop if there is one, otherwise
 * the pharmacy — because re-optimising a part-driven day from the pharmacy
 * would send them back across town.
 */
router.post('/plan/:id/optimize', requireAuth, wrap(async (req, res) => {
  const planId = Number(req.params.id);
  const { plan, error } = await editablePlan(req, planId);
  if (error) return res.status(error.code).json({ error: error.msg });

  const before = await loadPlan(planId);
  if (!before) return res.status(404).json({ error: 'No such route.' });
  const { settled, pending } = splitSettled(before.stops);
  if (pending.length < 2) {
    return res.json({ plan: before, changed: false, saved_miles: 0 });
  }

  const planDay = planDayOf(plan);
  const booked = await appts.onDate(planDay);
  // Where to measure from. The last stop they settled if there is one — a
  // part-driven day re-optimised from anywhere else sends them back across
  // town. Otherwise where they actually set off from, which is the gap this
  // closes: a rep leaving home in Dayton had their morning ordered to suit a
  // drive out of the home base. The base only when neither is known.
  const from = settled.length && settled[settled.length - 1].lat != null
    ? settled[settled.length - 1]
    : (before.start || before.base);
  // Open-ended, like the day it is re-ordering: what is left of the day ends
  // at its last stop. Solving it back to the pharmacy pulled the remaining
  // stops into a loop and put the far one in the middle.
  const ordered = rules.orderAround(
    from, pending, (s) => rules.find(booked, s.id, planDay), { endAt: scoring.OPEN }
  );
  const final = settled.map((s) => s.stop_id).concat(ordered.map((s) => s.stop_id));
  const was = before.stops.map((s) => s.stop_id).join(',');

  // A day often has two shortest orders of exactly the same length, and which
  // one comes back depends on the order it went in. Rewriting the route to
  // swap between them is churn: it buys no miles and buzzes the rep's phone.
  // So the test is not "is this a different order" but "is this a shorter
  // day", which also makes pressing the button twice do nothing the second
  // time.
  // Both measured from where the rep is actually driving from, which is the
  // same point the new order was solved for. Measuring from the pharmacy
  // while solving from Dayton compares a real day against an imaginary one:
  // the better order comes back longer, gets thrown away, and the button
  // reports no change while the rep drives to Cincinnati and back for
  // nothing.
  const origin = before.start || before.base;
  const wasMiles = scoring.routeLegs(origin, before.stops).totalMiles;
  const nowMiles = scoring.routeLegs(origin, settled.concat(ordered)).totalMiles;
  const changed = final.join(',') !== was && nowMiles < wasMiles - 0.05;

  if (changed) {
    await db.tx(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`planedit:${planId}`]);
      // Re-read under the lock: an order worked out from a stale copy of the
      // day would quietly undo an edit made while we were thinking.
      const now = (await client.query(
        'SELECT id FROM plan_stops WHERE plan_id = $1 ORDER BY seq', [planId]
      )).rows.map((r) => r.id).join(',');
      if (now !== was) return;
      await writeOrder(client, planId, final);
    });
  }

  const after = await loadPlan(planId);
  if (changed && plan.user_id !== req.user.id && plan.rep_active) {
    await notify.dayChanged({
      userId: plan.user_id, actorId: req.user.id, date: planDay, what: 'edited',
    });
  }
  res.json({
    plan: after,
    changed,
    saved_miles: Math.max(0, before.total_miles - after.total_miles),
    saved_minutes: Math.max(0, Math.round(before.total_minutes - after.total_minutes)),
  });
}));

// --------------------------------------------------------------- visits ----

// Why a rep did not go in. Six, because a list long enough to need scrolling
// on a phone in a parking lot is a list people pick the first item from.
const SKIP_REASONS = {
  closed: 'The office was closed',
  ran_out_of_time: 'Ran out of time',
  no_parking: 'Nowhere to park',
  unsafe: "Didn't feel safe",
  told_to_leave: 'Asked to leave',
  other: 'Something else',
};

router.get('/skip-reasons', requireAuth, (req, res) => res.json(SKIP_REASONS));

const OUTCOMES = {
  get prescriber() { return `Spoke with ${W().a_contact}`; },
  get coordinator() { return `Spoke with ${W().referral} coordinator`; },
  staff: 'Spoke with front desk / staff',
  materials: 'Left materials only',
  closed: 'Office closed / no access',
  declined: 'Declined — not interested',
};

router.get('/outcomes', requireAuth, (req, res) => res.json(OUTCOMES));

router.post('/visits', requireAuth, requirePermission('visits:write'), wrap(async (req, res) => {
  const b = req.body || {};
  const siteId = Number(b.site_id);
  if (!siteId) return res.status(400).json({ error: 'Which site?' });
  if (!OUTCOMES[b.outcome]) {
    return res.status(400).json({ error: 'Pick what happened on the visit.' });
  }
  const site = await db.one('SELECT id, lat, lng FROM sites WHERE id = $1 AND active', [siteId]);
  if (!site) return res.status(404).json({ error: 'No such site.' });

  // Trust the server for the distance, never a number the client sends: the
  // whole point of the geofence is that it cannot be typed in.
  let meters = null;
  const lat = b.lat === null || b.lat === undefined ? null : Number(b.lat);
  const lng = b.lng === null || b.lng === undefined ? null : Number(b.lng);
  if (Number.isFinite(lat) && Number.isFinite(lng) && site.lat != null && site.lng != null) {
    meters = scoring.miles({ lat, lng }, site) * 1609.34;
  }

  const plan = await db.one(
    'SELECT id FROM day_plans WHERE user_id = $1 AND plan_date = $2',
    [req.user.id, todayIn()]
  );

  const visit = await db.one(
    `INSERT INTO visits (site_id, user_id, plan_id, outcome, contact_name, contact_role,
                         note, next_action, next_visit_due, lat, lng, meters_from_site)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [siteId, req.user.id, plan ? plan.id : null, b.outcome,
     b.contact_name || null, b.contact_role || null, b.note || null,
     b.next_action || null, b.next_visit_due || null,
     Number.isFinite(lat) ? lat : null, Number.isFinite(lng) ? lng : null, meters]
  );

  if (plan) {
    await db.query(
      `UPDATE plan_stops SET status = 'done' WHERE plan_id = $1 AND site_id = $2`,
      [plan.id, siteId]
    );
  }
  // A named contact is worth keeping: for IG, the coordinator usually decides
  // where the referral goes, and the source list has none of them.
  if (b.save_contact && b.contact_name) {
    await db.query(
      `INSERT INTO site_contacts (site_id, name, role, created_by) VALUES ($1,$2,$3,$4)`,
      [siteId, String(b.contact_name).trim(), b.contact_role || null, req.user.id]
    );
  }
  res.status(201).json({ visit, geofence_meters: meters });
}));

router.get('/visits', requireAuth, wrap(async (req, res) => {
  const all = auth.can(req.user.role, 'visits:read:all');
  const params = [];
  let where = 'WHERE v.checked_in_at > now() - interval \'180 days\'';
  if (!all) { params.push(req.user.id); where += ` AND v.user_id = $${params.length}`; }
  else if (req.query.user_id) {
    params.push(Number(req.query.user_id)); where += ` AND v.user_id = $${params.length}`;
  }
  if (req.query.site_id) {
    params.push(Number(req.query.site_id)); where += ` AND v.site_id = $${params.length}`;
  }
  const rows = await db.many(
    `SELECT v.*, s.name AS site_name, s.city, s.zip, u.name AS rep
     FROM visits v JOIN sites s ON s.id = v.site_id JOIN users u ON u.id = v.user_id
     ${where} ORDER BY v.checked_in_at DESC LIMIT 500`,
    params
  );
  const fence = (await db.getSetting('geofence', { verified_meters: 250 })).verified_meters;
  res.json({
    visits: rows.map((v) => ({
      ...v,
      verified: v.meters_from_site == null ? null : Number(v.meters_from_site) <= fence,
    })),
    verified_meters: fence,
  });
}));

// ------------------------------------------------------------ referrals ----

router.get('/referrals', requireAuth, requirePermission('referrals:read'), wrap(async (req, res) => {
  res.json(await db.many(
    `SELECT r.*, s.name AS site_name, p.name AS provider_name, u.name AS logged_by_name,
            a.name AS attributed_name
     FROM referrals r
     LEFT JOIN sites s ON s.id = r.site_id
     LEFT JOIN providers p ON p.id = r.provider_id
     LEFT JOIN users u ON u.id = r.logged_by
     LEFT JOIN users a ON a.id = r.attributed_user_id
     ORDER BY r.received_date DESC, r.id DESC LIMIT 500`
  ));
}));

// What came before this referral, before it is saved.
//
// The same lookup the referral gets the moment it is logged, asked while
// the intake desk is still typing. It is worth showing then rather than
// afterwards for a plain reason: intake is the one place where somebody can
// still say "that is not right, the visit was the week before" while the
// paper is in front of them.
//
// Worded here exactly as it is worded everywhere else in core — a sequence,
// not a credit. "Followed Sam's visit, 9 days" is what the data says; "Sam
// won this referral" is not, and the difference is the subject of the note
// at the top of src/attribution.js. Anything that turns this into credit
// for a named person belongs to the optional add-on, which has its own
// basis for doing so, and renders into the slot beside it.
router.get('/referrals/preceding', requireAuth, requirePermission('referrals:write'),
  wrap(async (req, res) => {
    const siteId = Number(req.query.site_id);
    const date = String(req.query.date || todayIn());
    if (!siteId) return res.status(400).json({ error: `Which ${W().office}?` });

    const touch = await attribution.lastTouch(siteId, date);
    if (!touch) {
      return res.json({
        touch: null,
        window_days: attribution.WINDOW_DAYS,
      });
    }
    const who = touch.user_id
      ? await db.one('SELECT name, role FROM users WHERE id = $1', [touch.user_id])
      : null;
    res.json({
      touch: {
        kind: touch.kind,
        at: touch.at,
        days_after: touch.days_after,
        who: who ? who.name : null,
        role: who ? who.role : null,
        visit_id: touch.visit_id,
        call_id: touch.call_id,
      },
      window_days: attribution.WINDOW_DAYS,
    });
  }));

router.post('/referrals', requireAuth, requirePermission('referrals:write'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.received_date) return res.status(400).json({ error: 'When was it received?' });
  // A date Postgres cannot parse used to reach the INSERT and come back as
  // "Something went wrong on our end", which tells the person at the intake
  // desk nothing about the one field they need to fix. Found by the error log:
  // the first 500 it recorded was this.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.received_date).trim())
      || Number.isNaN(Date.parse(String(b.received_date).trim()))) {
    return res.status(400).json({ error: 'The received date must be a real date, as YYYY-MM-DD.' });
  }
  // A real date is not the same as a possible one. A typo in the year makes a
  // referral from 2025 or 2027, and both are quietly wrong everywhere
  // afterwards: the attribution window, the month it counts in, the dashboard
  // trend. Caught here, where somebody can still fix it.
  {
    const got = Date.parse(`${String(b.received_date).trim()}T12:00:00Z`);
    const nowDay = Date.parse(`${todayIn()}T12:00:00Z`);
    if (got > nowDay) {
      return res.status(400).json({ error: 'That date is in the future.' });
    }
    if (got < nowDay - 365 * 86400000) {
      return res.status(400).json({
        error: 'That date is more than a year ago — check the year.',
      });
    }
  }
  // A referral from a practice nobody has heard of.
  //
  // This used to be impossible: the endpoint needed an existing site or
  // prescriber, so the referral that matters most — one from somewhere no rep
  // has been and no caller has rung — was the one that could not be logged.
  // Intake either dropped it or hung it on the nearest wrong practice.
  //
  // The site is built the same way the importer builds one, because the point
  // is that these two paths meet. A practice typed in on Tuesday and imported
  // from a spreadsheet on Friday has to end up as one row: same address
  // normalisation, same ZIP centroid, same tier rule.
  let newSiteCreated = false;
  let fromNewSite = null;
  if (!b.site_id && !b.provider_id && b.new_site) {
    const n = b.new_site || {};
    const got = await findOrCreateSite(n, { source: 'intake', verified: false });
    if (got.error) return res.status(400).json({ error: got.error });
    fromNewSite = got.id;
    newSiteCreated = got.created;
  }

  if (!b.site_id && !b.provider_id && !fromNewSite) {
    return res.status(400).json({
      error: `Attach the ${W().referral} to a site or ${W().a_contact}, or give a new ${W().office}.`,
    });
  }
  // Any string used to go straight through to the database, where the CHECK
  // constraint turned it into a 500 with nothing useful in it for the person
  // at the intake desk.
  if (b.status != null && b.status !== '' && !referrals.isStatus(b.status)) {
    return res.status(400).json({
      error: `Status must be one of: ${referrals.STATUSES.join(', ')}.`,
    });
  }
  let siteId = b.site_id ? Number(b.site_id) : (fromNewSite || null);
  if (!siteId && b.provider_id) {
    const p = await db.one('SELECT site_id FROM providers WHERE id = $1', [Number(b.provider_id)]);
    siteId = p ? p.site_id : null;
  }
  // Nothing about a patient, in the one box on this screen a person can type
  // anything into. A soft guard, not a compliance control: it catches the
  // three shapes that are unmistakably a patient record, pasted out of a fax.
  {
    const hit = nophi.check(b.note);
    if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });
  }

  // The same practice and the same line, twice in three days, is almost
  // always one referral logged twice — a fax that came through on two
  // machines, or two people at the desk. Not refused outright, because a
  // practice really can send two: refused once, with the first one in the
  // reply, and sent again with duplicate_ok if intake says it is real.
  //
  // Checking and then inserting leaves a window two requests can both pass
  // through, which is exactly what a double-tapped Save on a slow connection
  // does. The check and the insert run under an advisory lock on the
  // practice and the line, so the second one waits and then sees the first.
  if (siteId && b.duplicate_ok !== true) {
    const twin = await db.one(
      `SELECT r.id, r.received_date::text AS received_date, r.therapy, r.status,
              u.name AS logged_by_name
         FROM referrals r LEFT JOIN users u ON u.id = r.logged_by
        WHERE r.site_id = $1
          AND COALESCE(r.therapy,'') = COALESCE($2,'')
          AND r.received_date >= $3::date - 3
          AND r.received_date <= $3::date + 3
        ORDER BY r.id DESC LIMIT 1`,
      [siteId, b.therapy || null, b.received_date]
    );
    if (twin) {
      return res.status(409).json({
        error: `${twin.therapy || `${W().A_referral}`} from this ${W().office} was already logged on `
          + `${twin.received_date}${twin.logged_by_name ? ' by ' + twin.logged_by_name : ''}. `
          + 'Send it again with duplicate_ok if this really is a second one.',
        existing: twin,
        duplicate: true,
      });
    }
  }

  // A referral from a practice the app had shut off.
  //
  // Both ways this happens are real: a practice retired in a tidy-up, and one
  // that told a caller not to ring. The referral attached fine, the practice
  // stayed hidden from every screen, and nobody was told — so the single
  // clearest signal a practice is worth having was also the one thing that
  // could not wake it up.
  let woken = null;
  if (siteId) {
    const before = await db.one(
      `SELECT id, name, city, active, do_not_call, lead, discovery_flagged_at
         FROM sites WHERE id = $1`, [siteId]
    );
    if (before && (!before.active || before.do_not_call || before.lead === 'dead'
        || before.discovery_flagged_at)) {
      await db.query(
        `UPDATE sites SET active = TRUE, do_not_call = FALSE, lead = 'lead',
                          lead_at = now(), lead_by = $2,
                          visit_policy = CASE WHEN visit_policy = 'no_reps' THEN 'unknown'
                                              ELSE visit_policy END,
                          -- and it goes back in the calling queue. The flag
                          -- says nobody answers the phone; a practice that
                          -- has just sent a patient is worth another try,
                          -- and leaving it off the list would be the app
                          -- holding a grudge.
                          discovery_flagged_at = NULL, discovery_flag_tries = NULL,
                          discovery_cleared_at = now(), discovery_cleared_by = $2,
                          updated_at = now()
          WHERE id = $1`,
        [siteId, req.user.id]
      );
      woken = {
        id: before.id,
        name: before.name,
        city: before.city,
        was: !before.active ? 'retired'
          : before.do_not_call ? 'marked do-not-contact'
            : before.lead === 'dead' ? 'written off'
              : 'off the call list',
      };
    }
  }

  const row = await db.tx(async (client) => {
    if (siteId) {
      // One writer at a time per practice and line. Cheap, held for the
      // length of this insert, and released when the transaction ends.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
        [`referral:${siteId}:${b.therapy || ''}`]);
      if (b.duplicate_ok !== true) {
        const { rows: again } = await client.query(
          `SELECT id FROM referrals
            WHERE site_id = $1 AND COALESCE(therapy,'') = COALESCE($2,'')
              AND received_date >= $3::date - 3 AND received_date <= $3::date + 3
            LIMIT 1`,
          [siteId, b.therapy || null, b.received_date]
        );
        // Somebody logged the same thing while this request was waiting for
        // the lock. Reported the same way as the check above it.
        if (again.length) return { duplicate: again[0].id };
      }
    }
    const { rows } = await client.query(
      `INSERT INTO referrals (site_id, provider_id, received_date, therapy, status, logged_by, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [siteId, b.provider_id ? Number(b.provider_id) : null, b.received_date,
       b.therapy || null, b.status || 'received', req.user.id, b.note || null]
    );
    // How far the practice has got. Inside the transaction with the referral,
    // because a referral that saved and a stage that did not is exactly the
    // discrepancy this feature exists to make visible.
    //
    // Credited to nobody yet, on purpose. Who earned a referral is
    // attribution.attach()'s question — it owns the 60-day window and is not
    // allowed a second opinion — and it has not run at this point. The
    // user_id is filled in below once it answers.
    const moved = await stagestore.apply(client, siteId, {
      cause: 'referral', referral_id: rows[0].id,
    });
    return { ...rows[0], stage_event_id: moved ? moved.event.id : null };
  });
  if (row && row.duplicate) {
    const twin = await db.one(
      `SELECT r.id, r.received_date::text AS received_date, r.therapy, r.status,
              u.name AS logged_by_name
         FROM referrals r LEFT JOIN users u ON u.id = r.logged_by
        WHERE r.id = $1`,
      [row.duplicate]
    );
    return res.status(409).json({
      error: `That ${W().referral} was logged a moment ago. Send it again with duplicate_ok `
        + 'if this really is a second one.',
      existing: twin,
      duplicate: true,
    });
  }

  // What had we been doing at this practice before it came in? Awaited rather
  // than fired off, because the answer goes straight back to whoever logged it
  // — "Sam visited them nine days ago" is the whole point, and it is worth the
  // one extra query. attach() never throws: a referral that was logged stays
  // logged whether or not the lookback worked.
  // A practice that arrived from a referral needs a manager to look at it.
  // After the insert, so a notification can never cost somebody the referral.
  if (newSiteCreated && fromNewSite) {
    const managers = await db.many(
      "SELECT id FROM users WHERE active AND role = 'manager'"
    ).catch(() => []);
    await notify.newPracticeFromReferral({
      managerIds: managers.map((m) => m.id),
      actorId: req.user.id,
      siteId: fromNewSite,
      name: cleanText((b.new_site || {}).name),
      city: cleanText((b.new_site || {}).city),
    }).catch(() => {});
  }

  // A practice referring from behind a closed door is the most interesting
  // thing that can happen to this list, and somebody has to look at it.
  if (woken) {
    const managers = await db.many(
      "SELECT id FROM users WHERE active AND role = 'manager'"
    ).catch(() => []);
    await notify.practiceWokeUp({
      managerIds: managers.map((m) => m.id),
      actorId: req.user.id,
      siteId: woken.id,
      name: woken.name,
      city: woken.city,
      was: woken.was,
    }).catch(() => {});
  }

  const touch = await attribution.attach(row.id, siteId, b.received_date);
  let who = null;
  if (touch && touch.user_id) {
    const u = await db.one('SELECT name FROM users WHERE id = $1', [touch.user_id]);
    who = u ? u.name : null;
  }
  // Now that attribution has answered, the stage advance this referral caused
  // can be credited to the same person it credited. One source of truth for
  // "whose work led to this", read rather than recomputed. Never throws: a
  // referral that was logged stays logged, and an uncredited advance is worth
  // more than a lost one.
  if (row.stage_event_id && touch && touch.user_id) {
    await db.query(
      'UPDATE site_stage_events SET user_id = $2 WHERE id = $1 AND user_id IS NULL',
      [row.stage_event_id, touch.user_id]
    ).catch(() => {});
  }
  // The attribution answer rides along with the event. attach() has just
  // worked out the last touch on the 60-day window and stored it, so anything
  // that wants to credit a person reads it from here rather than running the
  // same lookback again — two copies of that window would drift, and the
  // window itself is not ours to change.
  events.emit('referral.logged', {
    referral_id: row.id,
    site_id: siteId,
    received_date: row.received_date,
    status: row.status,
    therapy: row.therapy,
    logged_by: req.user.id,
    reactivated: woken ? { was: woken.was } : null,
    touch: touch || null,
  });
  res.status(201).json({
    ...row,
    site_created: newSiteCreated,
    // what logging this referral woke up, so the screen can say so
    reactivated: woken,
    followed: touch ? { ...touch, name: who } : null,
  });
}));

// The moves, for the screen that offers them.
//
// Served rather than written into the page so there is one copy of the rules.
// A second list in the browser drifts from this one the first time anybody
// changes either, and the symptom is a button that offers a move the server
// then refuses.
router.get('/referrals/statuses', requireAuth, requirePermission('referrals:read'),
  (req, res) => {
    res.json({
      statuses: referrals.STATUSES,
      moves: referrals.MOVES,
      label: referrals.LABEL,
      needs_reason: [...referrals.NEEDS_REASON],
      needs_chase_by: [...referrals.NEEDS_CHASE_BY],
      final: referrals.FINAL,
    });
  });

// Move a referral along.
//
// The status was set once, when it was logged, and never again — so a
// referral could not visibly reach "patient on service", which is the only
// state that says the program worked. Where it may go from where it is
// lives in src/referrals.js; this reads, checks and writes.
router.patch('/referrals/:id', requireAuth, requirePermission('referrals:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    const row = await db.one(
      `SELECT r.id, r.status, r.therapy, r.attributed_user_id, r.site_id,
              s.name AS site_name, u.role AS attributed_role
         FROM referrals r
         LEFT JOIN sites s ON s.id = r.site_id
         LEFT JOIN users u ON u.id = r.attributed_user_id
        WHERE r.id = $1`,
      [id]
    );
    if (!row) return res.status(404).json({ error: `No such ${W().referral}.` });

    // Logged under the wrong practice, which happens: two practices with
    // almost the same name, or a fax with the referring office in small print
    // at the bottom. There was no way to correct it, so the choices were a
    // wrong attribution for ever or deleting the referral and losing it.
    //
    // Only while it is still being worked. Once a patient is on service the
    // referral has been counted, reported and attributed, and moving it
    // underneath all that is a different and much larger thing.
    const moving = b.site_id !== undefined || b.therapy !== undefined;
    if (moving) {
      if (!['received', 'missing_info'].includes(row.status)) {
        return res.status(409).json({
          error: `This ${W().referral} is "${row.status}" — the ${W().office} can only be corrected `
            + 'while it is still received or waiting on information.',
        });
      }
      if (b.site_id !== undefined) {
        const to2 = Number(b.site_id);
        if (!Number.isInteger(to2) || to2 <= 0) {
          return res.status(400).json({ error: `Which ${W().office} should it be?` });
        }
        const site = await db.one('SELECT id FROM sites WHERE id = $1', [to2]);
        if (!site) return res.status(404).json({ error: `No such ${W().office}.` });
      }
    }

    const to = String(b.status || '').trim();
    const reason = typeof b.status_reason === 'string' ? b.status_reason.trim() : null;
    const chaseBy = typeof b.chase_by === 'string' ? b.chase_by.trim() : null;

    // A correction on its own is allowed to leave the status where it is.
    if (moving && !to) {
      const fixed = await db.one(
        `UPDATE referrals
            SET site_id = COALESCE($2, site_id),
                therapy = CASE WHEN $3::text IS NULL THEN therapy
                               ELSE NULLIF($3, '') END,
                -- the old lookback was about a different practice
                attributed_kind = NULL, attributed_visit_id = NULL,
                attributed_call_id = NULL, attributed_user_id = NULL,
                attributed_at = NULL, days_after = NULL, attributed_checked_at = NULL
          WHERE id = $1 AND status = $4
        RETURNING *`,
        [id, b.site_id === undefined ? null : Number(b.site_id),
          b.therapy === undefined ? null : String(b.therapy).trim(), row.status]
      );
      if (!fixed) {
        return res.status(409).json({
          error: `Somebody moved this ${W().referral} while you were looking at it.`,
        });
      }
      // Work out again what preceded it, now that it is about a different
      // practice. Never throws into this request.
      const again = await attribution.attach(
        fixed.id, fixed.site_id, String(fixed.received_date).slice(0, 10)
      );
      // Moved to a different practice, so the old lookback — and anything
      // derived from it — is about the wrong building now. The event carries
      // both the practice it left and the one it landed on.
      events.emit('referral.updated', {
        referral_id: fixed.id,
        site_id: fixed.site_id,
        moved_from_site_id: row.site_id,
        received_date: fixed.received_date,
        status: fixed.status,
        was: row.status,
        attributed_user_id: row.attributed_user_id,
        touch: again || null,
      });
      return res.json({ ...fixed, followed: again });
    }

    const verdict = referrals.check({ from: row.status, to, reason, chaseBy });
    if (!verdict.ok) return res.status(400).json({ error: verdict.error });

    // The status is part of the WHERE, not just the SET.
    //
    // Two people on two screens is not a rare case here: intake moves a
    // referral to accepted while a manager, reading a stale list, marks the
    // same one declined. Both screens said "received", both moves were legal
    // from that state, and the last one to land won — quietly, over a
    // finished referral.
    //
    // Two guards, because they catch different things. if_status is what the
    // screen was showing when somebody pressed the button, and it catches a
    // stale screen. Guarding the UPDATE on the status this request read
    // catches the narrower race where two requests interleave between the
    // read and the write. A screen that sends neither gets the second
    // protection only, which is the old behaviour and no worse.
    const expect = typeof b.if_status === 'string' && b.if_status.trim()
      ? b.if_status.trim() : row.status;
    // A conflict means somebody else moved it. A status nobody has ever
    // heard of means the request is wrong, and saying "somebody moved this"
    // about it sends the reader looking for a person who does not exist.
    if (expect !== row.status && !referrals.isStatus(expect)) {
      return res.status(400).json({
        error: `"${expect}" is not a status. It is one of: ${referrals.STATUSES.join(', ')}.`,
      });
    }
    if (expect !== row.status) {
      return res.status(409).json({
        error: `Somebody moved this ${W().referral} to "${row.status}" while you were looking `
          + 'at it. Open it again and decide from there.',
        status: row.status,
      });
    }
    const result = await db.query(
      `UPDATE referrals
          SET status = $2,
              -- Kept only where the new state asks for it, so an old reason
              -- cannot sit under a state it was never about.
              status_reason = CASE WHEN $3::text IS NULL THEN status_reason ELSE $3 END,
              chase_by = CASE WHEN $4::date IS NULL THEN NULL ELSE $4::date END,
              status_changed_at = now(),
              status_changed_by = $5,
              external_ref = COALESCE($6, external_ref)
        WHERE id = $1 AND status = $7
      RETURNING *`,
      [id, to, referrals.NEEDS_REASON.has(to) ? reason : null,
        referrals.NEEDS_CHASE_BY.has(to) ? chaseBy : null,
        req.user.id, typeof b.external_ref === 'string' ? b.external_ref.trim() || null : null,
        row.status]
    );
    if (!result.rowCount) {
      const now = await db.one('SELECT status FROM referrals WHERE id = $1', [id]);
      return res.status(409).json({
        error: `Somebody moved this ${W().referral} to "${now ? now.status : 'another state'}" `
          + 'while you were looking at it. Open it again and decide from there.',
        status: now ? now.status : null,
      });
    }
    const saved = result.rows[0];

    // A practice that starts referring is worth seeing more often. The
    // cadence only ever tightens here: a manager who has deliberately set a
    // practice to every fortnight does not want that loosened to a month
    // because a referral came in.
    let cadence = null;
    if (to === 'started' && saved.site_id) {
      const tightened = await db.one(
        `UPDATE sites SET cadence_days = 30, updated_at = now()
          WHERE id = $1 AND cadence_days > 30
        RETURNING id, cadence_days`,
        [saved.site_id]
      );
      if (tightened) cadence = 30;
    }

    // Tell whoever was there before it came in — but only for an ending, and
    // only somebody who was actually out doing the work. A manager moving a
    // referral they attributed to themselves gets nothing, which push() in
    // src/notify.js already handles.
    if (referrals.WORTH_TELLING.has(to)
        && row.attributed_user_id
        && ['rep', 'caller'].includes(row.attributed_role)) {
      await notify.referralMoved({
        userId: row.attributed_user_id,
        actorId: req.user.id,
        status: to,
        siteName: row.site_name || `${W().a_office}`,
        therapy: row.therapy || null,
      });
    }

    events.emit('referral.updated', {
      referral_id: saved.id,
      site_id: saved.site_id,
      received_date: saved.received_date,
      status: saved.status,
      was: row.status,
      attributed_user_id: row.attributed_user_id,
    });
    return res.json({ ...saved, cadence_days: cadence });
  }));

// Did the field program precede the referrals, and by how long? Counts, not
// a league table — see the note at the top of src/attribution.js about why
// this must never turn into a per-person payout figure.
router.get('/referrals/summary', requireAuth, requirePermission('referrals:read'),
  wrap(async (req, res) => {
    res.json(await attribution.summary({ days: req.query.days }));
  }));

// What one person's own visits and calls were followed by. Yours by default;
// a manager may ask about somebody else, and nobody else can.
router.get('/referrals/mine', requireAuth, wrap(async (req, res) => {
  let who = req.user.id;
  if (req.query.user_id && Number(req.query.user_id) !== req.user.id) {
    if (!auth.can(req.user.role, 'visits:read:all')) {
      return res.status(403).json({ error: 'You can only see your own.' });
    }
    who = Number(req.query.user_id);
  }
  return res.json(await attribution.forUser(who, { days: req.query.days }));
}));

router.get('/providers/search', requireAuth, wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  if (q.length < 2) return res.json([]);
  res.json(await db.many(
    `SELECT p.id, p.npi, p.name, p.credential, p.subspecialty, p.specialty,
            s.id AS site_id, s.name AS site_name, s.city
     FROM providers p JOIN sites s ON s.id = p.site_id
     WHERE p.active AND (lower(p.name) LIKE $1 OR p.npi LIKE $1)
     ORDER BY EXISTS (SELECT 1 FROM provider_therapies pt
                       WHERE pt.provider_id = p.id) DESC,
              p.is_ig_relevant DESC, p.name LIMIT 25`,
    [`%${q}%`]
  ));
}));

// ---------------------------------------------------------- stuck list ----
//
// The health check: everything that has stopped moving. An empty list means
// the loop is closed. See src/stuck.js for what counts as stopped.

router.get('/stuck', requireAuth, requirePermission('dashboard'), wrap(async (req, res) => {
  res.json(await stuck.list());
}));

// Compare the list with the last time anybody looked and tell the managers if
// it grew. Runs on a timer; the endpoint exists so it can be fired by hand
// and so it is testable without waiting a day.
router.post('/stuck/check', requireAuth, requirePermission('dashboard'),
  wrap(async (req, res) => {
    // No actor on purpose. Notices normally drop when the person who caused
    // them is the person being told — but nobody causes the list to grow, and
    // the manager who happens to press this must still hear about it.
    res.json(await stuck.check({ actorId: null, notify }));
  }));

// ------------------------------------------------------------ dashboard ----

router.get('/dashboard', requireAuth, requirePermission('dashboard'), wrap(async (req, res) => {
  const fence = (await db.getSetting('geofence', { verified_meters: 250 })).verified_meters;

  const activity = await db.one(
    `SELECT
       count(*)::int AS visits_7,
       count(DISTINCT site_id)::int AS sites_7,
       (count(*) FILTER (WHERE meters_from_site IS NOT NULL))::int AS with_gps,
       (count(*) FILTER (WHERE meters_from_site <= $1))::int AS at_address
     FROM visits WHERE checked_in_at > now() - interval '7 days'`,
    [fence]
  );

  // u.role comes back so the dashboard can tell a rep from a manager who
  // happens to be able to log a visit. Managers were appearing in the "by rep"
  // table with a row of zeros, which reads as a rep who did nothing all month.
  const byRep = await db.many(
    `SELECT u.id, u.name, u.role,
            (count(v.id) FILTER (WHERE v.checked_in_at > now() - interval '7 days'))::int AS visits_7,
            (count(v.id) FILTER (WHERE v.checked_in_at > now() - interval '30 days'))::int AS visits_30,
            (count(v.id) FILTER (WHERE v.checked_in_at > now() - interval '30 days'
                                   AND v.meters_from_site <= $1))::int AS verified_30,
            (count(v.id) FILTER (WHERE v.checked_in_at > now() - interval '30 days'
                                   AND v.meters_from_site IS NOT NULL))::int AS gps_30
     FROM users u LEFT JOIN visits v ON v.user_id = u.id
     WHERE u.role IN ('rep','manager') AND u.active
     GROUP BY u.id, u.name, u.role ORDER BY visits_30 DESC, u.name`,
    [fence]
  );

  const referrals = await db.many(
    `SELECT to_char(date_trunc('month', received_date), 'YYYY-MM') AS month,
            count(*)::int AS n
     FROM referrals WHERE received_date > current_date - interval '12 months'
     GROUP BY 1 ORDER BY 1`
  );

  // This week so far.
  //
  // Four figures, and the only one that is a reproach is the third.
  //
  // It is not "skipped with no reason", which is what the brief asked for and
  // what the first version of this counted. Skipping asks for a reason and
  // refuses without one — PATCH /plan/stops/:stopId has done that since skipping
  // existed — so that figure reads zero for ever and tells a manager their
  // week is clean when it may not be.
  //
  // The thing that actually happens is a stop left pending on a day that has
  // been and gone: the rep neither went nor said why, and the practice simply
  // did not get visited. That is the one somebody has to go and ask about,
  // and it is the one that silently carries over.
  //
  // The week runs Monday to today in the business timezone, not the last seven
  // days — a manager asking "how is this week going" on a Tuesday does not
  // mean "since last Wednesday", and a rolling window makes Monday morning
  // look like a full week's work.
  //
  // Counted off plan_stops, not visits: planned is a number only the plan
  // knows, and a visit logged at a practice that was never on a route would
  // otherwise push "done" above "planned".
  const week = await db.one(
    `WITH wk AS (
       SELECT date_trunc('week', $1::date)::date AS mon, $1::date AS today
     ),
     -- Prefixed, because a CTE named for a table shadows that table inside
     -- its own body: one called "calls" resolves to itself, not to the calls
     -- table, and the failure reads "column c.site_id does not exist".
     wk_stops AS (
       SELECT count(*)::int AS planned,
              (count(*) FILTER (WHERE ps.status = 'done'))::int AS done,
              (count(*) FILTER (WHERE ps.status = 'skipped'))::int AS skipped,
              -- A day still being driven is not a day anybody failed at, so
              -- today's pending stops do not count.
              (count(*) FILTER (WHERE ps.status = 'pending'
                                  AND p.plan_date < wk.today))::int AS left_undone
         FROM plan_stops ps
         JOIN day_plans p ON p.id = ps.plan_id
         CROSS JOIN wk
        WHERE p.plan_date BETWEEN wk.mon AND wk.today
     ),
     wk_calls AS (
       SELECT count(*)::int AS n FROM calls c CROSS JOIN wk
        WHERE (c.called_at AT TIME ZONE $2)::date BETWEEN wk.mon AND wk.today
     ),
     wk_refs AS (
       -- "Linked" is not a stored flag: core attribution works the sequence
       -- out when asked, deliberately, so there is nothing here to go stale
       -- or to contradict the practice record. Same condition as
       -- src/attribution.js — a finished visit or a call somebody answered,
       -- at the same practice, inside the window.
       SELECT count(*)::int AS n,
              (count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM visits v
                  WHERE v.site_id = r.site_id AND v.status = 'complete'
                    AND v.checked_in_at IS NOT NULL
                    AND v.checked_in_at::date <= r.received_date
                    AND v.checked_in_at::date >= r.received_date - $3::int
                 UNION ALL
                 SELECT 1 FROM calls c
                  WHERE c.site_id = r.site_id
                    AND c.outcome IN ('reached', 'gatekeeper')
                    AND c.called_at::date <= r.received_date
                    AND c.called_at::date >= r.received_date - $3::int
              )))::int AS linked
         FROM referrals r CROSS JOIN wk
        WHERE r.received_date BETWEEN wk.mon AND wk.today
     )
     SELECT wk.mon::text AS from_date, wk.today::text AS to_date,
            wk_stops.planned, wk_stops.done, wk_stops.skipped, wk_stops.left_undone,
            wk_calls.n AS calls, wk_refs.n AS referrals,
            wk_refs.linked AS referrals_linked
       FROM wk, wk_stops, wk_calls, wk_refs`,
    [todayIn(), businessTz(), ATTRIB_WINDOW_DAYS]
  );

  const coverage = await db.one(
    `SELECT count(*)::int AS sites,
            -- practices with prescribers on any line we serve, not IG alone:
            -- one imported from the asthma book has asthma prescribers and no
            -- IG ones, and counting it as uncovered was simply wrong
            (count(*) FILTER (WHERE therapy_mix <> '{}'::jsonb OR n_ig > 0))::int
              AS served_sites,
            (count(*) FILTER (WHERE tier = 'A'))::int AS tier_a,
            (count(*) FILTER (WHERE n_split > 0))::int AS winnable,
            -- what the phones have established, which is the slow number the
            -- whole calling job exists to move
            (count(*) FILTER (WHERE intel_verified_at IS NOT NULL))::int AS confirmed,
            (count(*) FILTER (WHERE lead = 'lead'))::int AS leads,
            (count(*) FILTER (WHERE lead = 'maybe'))::int AS warm,
            (count(*) FILTER (WHERE do_not_call OR visit_policy = 'no_reps'))::int AS off_limits,
            (count(*) FILTER (WHERE assigned_to IS NOT NULL))::int AS assigned
     FROM sites WHERE active`
  );

  // ---- the calling side ---------------------------------------------------
  const calling = await db.one(
    `SELECT (count(*) FILTER (WHERE called_at > now() - interval '7 days'))::int  AS calls_7,
            (count(*) FILTER (WHERE called_at > now() - interval '30 days'))::int AS calls_30,
            (count(*) FILTER (WHERE called_at > now() - interval '7 days'
                                AND outcome = 'reached'))::int                    AS reached_7,
            (count(*) FILTER (WHERE called_at > now() - interval '30 days'
                                AND outcome = 'reached'))::int                    AS reached_30,
            (count(*) FILTER (WHERE called_at > now() - interval '30 days'
                                AND lead = 'lead'))::int                          AS leads_30,
            (count(DISTINCT site_id) FILTER (WHERE called_at > now() - interval '30 days'))::int
              AS sites_30
       FROM calls`
  );

  const byCaller = await db.many(
    `SELECT u.id, u.name,
            (count(c.id) FILTER (WHERE c.called_at > now() - interval '7 days'))::int  AS calls_7,
            (count(c.id) FILTER (WHERE c.called_at > now() - interval '30 days'))::int AS calls_30,
            (count(c.id) FILTER (WHERE c.called_at > now() - interval '30 days'
                                   AND c.outcome = 'reached'))::int                    AS reached_30,
            (count(c.id) FILTER (WHERE c.called_at > now() - interval '30 days'
                                   AND c.lead = 'lead'))::int                          AS leads_30,
            max(c.called_at) AS last_call
       FROM users u LEFT JOIN calls c ON c.user_id = u.id
      WHERE u.active AND (u.role = 'caller' OR c.id IS NOT NULL)
      GROUP BY u.id, u.name ORDER BY calls_30 DESC, u.name`
  );

  // ---- daily series, for the charts --------------------------------------
  // One row per day for the last 30 whether or not anything happened, so a
  // quiet Tuesday is a gap in the line rather than a missing point that makes
  // the chart lie about the shape of the week.
  const series = await db.many(
    `WITH days AS (
       SELECT generate_series($2::date - 29, $2::date, interval '1 day')::date AS d
     )
     SELECT to_char(days.d, 'YYYY-MM-DD') AS day,
            (SELECT count(*) FROM visits v
              WHERE (v.checked_in_at AT TIME ZONE $1)::date = days.d
                AND v.status = 'complete')::int AS visits,
            (SELECT count(*) FROM calls c
              WHERE (c.called_at AT TIME ZONE $1)::date = days.d)::int AS calls,
            (SELECT count(*) FROM calls c
              WHERE (c.called_at AT TIME ZONE $1)::date = days.d
                AND c.outcome = 'reached')::int AS reached,
            (SELECT count(*) FROM referrals r
              WHERE r.received_date = days.d)::int AS referrals
       FROM days ORDER BY days.d`,
    // current_date here would be the database session's date, which on a
    // UTC host is already tomorrow by early evening: the last point of the
    // chart would always read zero. todayIn() is the business day.
    [zone.get(), todayIn()]
  );

  // ---- the same thirty days, split by the person who did the work --------
  //
  // Calls and visits only. Referrals are deliberately NOT split by person
  // anywhere in this app: crediting individuals with referral counts is the
  // shape the Anti-Kickback Statute is about, and the rule is set out at the
  // top of src/attribution.js.
  const peopleRows = await db.many(
    `WITH days AS (
       SELECT generate_series($2::date - 29, $2::date, interval '1 day')::date AS d
     ),
     folk AS (
       SELECT id, name, role FROM users WHERE active AND role IN ('rep', 'caller', 'manager')
     )
     SELECT f.id, f.name, f.role, to_char(days.d, 'YYYY-MM-DD') AS day,
            (SELECT count(*) FROM visits v
              WHERE v.user_id = f.id AND v.status = 'complete'
                AND (v.checked_in_at AT TIME ZONE $1)::date = days.d)::int AS visits,
            (SELECT count(*) FROM calls c
              WHERE c.user_id = f.id
                AND (c.called_at AT TIME ZONE $1)::date = days.d)::int AS calls
       FROM folk f CROSS JOIN days
      ORDER BY f.name, days.d`,
    [zone.get(), todayIn()]
  );
  // Pivot into one row per person carrying a 30-long array, which is the shape
  // the chart wants, and drop anybody who did nothing at all in the window —
  // a flat line at zero per inactive account is noise on a chart with six
  // lines on it already.
  const seriesPeople = [];
  for (const r of peopleRows) {
    let person = seriesPeople.find((p) => p.id === r.id);
    if (!person) {
      person = { id: r.id, name: r.name, role: r.role, days: [], visits: [], calls: [] };
      seriesPeople.push(person);
    }
    person.days.push(r.day);
    person.visits.push(r.visits);
    person.calls.push(r.calls);
  }
  const didSomething = (a) => a.reduce((x, y) => x + y, 0) > 0;
  const seriesByPerson = seriesPeople
    .filter((p) => didSomething(p.visits) || didSomething(p.calls));

  // ---- what the phones actually established ------------------------------
  //
  // Not "how many calls", which goes up when nothing is working. What a call
  // turned into: a booking, a practice worth a rep's time, a number or address
  // that needs fixing, a door held shut at reception.
  const outcomes = await db.one(
    `SELECT count(*)::int AS calls,
            (count(*) FILTER (WHERE appointment_at IS NOT NULL))::int    AS appointments,
            (count(*) FILTER (WHERE lead = 'lead'))::int                 AS worth_a_visit,
            (count(*) FILTER (WHERE outcome = 'reached'))::int           AS reached,
            (count(*) FILTER (WHERE outcome = 'gatekeeper'))::int        AS blocked,
            (count(*) FILTER (WHERE outcome = 'wrong_number'))::int      AS wrong_number,
            (count(*) FILTER (WHERE outcome = 'wrong_address'))::int     AS wrong_address,
            (count(*) FILTER (WHERE outcome = 'callback'))::int          AS callbacks,
            (count(*) FILTER (WHERE outcome IN ('voicemail','no_answer')))::int AS unanswered,
            (count(*) FILTER (WHERE outcome = 'refused'))::int           AS refused,
            count(DISTINCT site_id)::int                                 AS practices
       FROM calls WHERE called_at > now() - interval '30 days'`
  );

  const neverVisited = await db.one(
    `SELECT count(*)::int AS n FROM sites s
     WHERE s.active AND (s.therapy_mix <> '{}'::jsonb OR s.n_ig > 0)
       AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.site_id = s.id)`
  );

  // Attribution: did referrals go up in the 60 days after a visit compared with
  // the 60 before? This is what eventually turns the score into a measurement.
  const attribution = await db.many(
    `WITH first_visit AS (
       SELECT site_id, min(checked_in_at)::date AS d FROM visits GROUP BY site_id
     )
     SELECT s.id, s.name, fv.d AS first_visit,
            (count(r.id) FILTER (WHERE r.received_date >  fv.d
                                   AND r.received_date <= fv.d + 60))::int AS after_60,
            (count(r.id) FILTER (WHERE r.received_date <= fv.d
                                   AND r.received_date >  fv.d - 60))::int AS before_60
     FROM first_visit fv
     JOIN sites s ON s.id = fv.site_id
     LEFT JOIN referrals r ON r.site_id = s.id
     GROUP BY s.id, s.name, fv.d
     ORDER BY after_60 DESC, s.name LIMIT 25`
  );

  const topTargets = (await listSites())
    .sort((a, b) => b.score - a.score).slice(0, 10)
    .map((s) => ({
      id: s.id, name: s.name, zone: s.zone, score: s.score,
      n_ig: s.n_ig, n_split: s.n_split, dom_category: s.dom_category,
      therapy_mix: s.therapy_mix, n_providers: s.n_providers, lead: s.lead,
      last_visit_at: s.last_visit_at,
    }));

  res.json({
    activity: {
      ...activity,
      at_address_pct: activity.with_gps ? Math.round(activity.at_address / activity.with_gps * 100) : null,
    },
    by_rep: byRep,
    week,
    calling,
    by_caller: byCaller,
    series,
    series_by_person: seriesByPerson,
    outcomes,
    referrals_by_month: referrals,
    coverage: { ...coverage, never_visited: neverVisited.n },
    attribution,
    top_targets: topTargets,
    verified_meters: fence,
  });
}));

// --------------------------------------------------------------- import ----

// The columns a person picked on the import screen, sent as JSON beside the
// file: { field: "Header in the file" }. Without any, the last mapping that
// was committed is offered again, minus anything that switched a column off —
// a different file deserves a fresh guess for the columns it does have.
async function chosenMapping(req) {
  const raw = req.body && req.body.mapping;
  if (raw) {
    try {
      const m = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (m && typeof m === 'object' && !Array.isArray(m)) return { mapping: m, source: 'chosen' };
    } catch (e) { /* fall through to the saved one */ }
  }
  const saved = await db.getSetting('import_mapping', {});
  const kept = Object.fromEntries(Object.entries(saved || {}).filter(([, v]) => v));
  return { mapping: Object.keys(kept).length ? kept : null, source: Object.keys(kept).length ? 'saved' : 'guessed' };
}

// What each field is for, in the order the screen lists them.
const IMPORT_FIELDS = () => {
  const w = require('../terms').words();
  return [
    { key: 'name', label: `${w.Contact} name`, required: true },
    { key: 'address', label: 'Street address', required: true },
    { key: 'city', label: 'City' },
    { key: 'state', label: 'State' },
    { key: 'zip', label: 'ZIP code', note: 'or latitude and longitude' },
    { key: 'lat', label: 'Latitude' },
    { key: 'lng', label: 'Longitude' },
    { key: 'npi', label: 'ID', note: 'NPI or your own; made up from name and address if blank' },
    { key: 'account', label: `${w.Office} name` },
    { key: 'phone', label: 'Phone' },
    { key: 'specialty', label: 'Specialty' },
    { key: 'subspecialty', label: 'Second specialty' },
    { key: 'credential', label: 'Credential' },
    { key: 'therapy', label: w.Product },
    { key: 'claims', label: 'Volume', note: 'how much business they could send' },
    { key: 'patients', label: 'Second volume' },
    { key: 'sendsTo', label: 'Who they use now' },
    { key: 'sendShare', label: 'Share they send there' },
    { key: 'facility', label: 'Legal or billing name' },
    { key: 'county', label: 'County' },
  ].filter((f) => Object.prototype.hasOwnProperty.call(require('../importer').FIELD_ALIASES, f.key));
};

// Every column the first readable sheet has, for the mapping screen.
async function fileHeaders(filePath) {
  const imp = require('../importer');
  const wb = await imp.readWorkbook(filePath);
  for (const name of wb.names) {
    const read = imp.readSheet(wb.grids[name] || []);
    if (read.headers.length) return read.headers.filter((h) => !/^__col\d+$/.test(h));
  }
  return [];
}

// Preview first, always. The manager sees what would change before committing.
router.post('/import/preview', requireAuth, requirePermission('import'),
  upload.single('file'), wrap(async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Attach a spreadsheet.' });
    // A file that cannot be parsed will never be committed, so it has no
    // reason to sit in the temp directory until the sweeper notices it. The
    // commit path already did this; the preview did not.
    const chosen = await chosenMapping(req);
    let headers = [];
    try { headers = await fileHeaders(req.file.path); } catch (e) { headers = []; }
    let parsed;
    try {
      parsed = await parseWorkbook(req.file.path, req.file.originalname, { mapping: chosen.mapping });
    } catch (e) {
      // Kept so the screen can offer the mapping: a file whose columns were
      // not recognised is fixed by picking them, not by editing the file.
      if (!headers.length) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        error: e.message, headers, fields: IMPORT_FIELDS(),
        mapping: chosen.mapping || {}, token: headers.length ? req.file.filename : undefined,
      });
    }
    {
      const existing = await db.many('SELECT addr_key FROM sites');
      const known = new Set(existing.map((r) => r.addr_key));
      const existingNpi = new Set((await db.many('SELECT npi FROM providers')).map((r) => r.npi));
      const newSites = parsed.sites.filter((s) => !known.has(s.addrKey)).length;
      const newProviders = parsed.sites
        .flatMap((s) => s.providers)
        .filter((p) => !existingNpi.has(p.npi)).length;

      res.json({
        filename: parsed.filename,
        sheet: parsed.sheetName,
        mapping: parsed.mapping,
        mapping_source: chosen.source,
        headers,
        fields: IMPORT_FIELDS(),
        row_count: parsed.rowCount,
        skipped: parsed.skipped,
        site_count: parsed.sites.length,
        sites_new: newSites,
        sites_existing: parsed.sites.length - newSites,
        provider_count: parsed.sites.reduce((a, s) => a + s.nProviders, 0),
        providers_new: newProviders,
        // Kept for anything still reading it, but the screen shows one tile per
        // therapy line the file actually carries. A count of IG-relevant
        // specialties on an asthma import is a number about the wrong thing.
        ig_count: parsed.sites.reduce((a, s) => a + s.nIg, 0),
        // which therapy lines this file carries, and how much of each — the
        // manager should see that before a multi-sheet workbook lands
        sheets: parsed.sheets,
        therapies: parsed.therapies.map((code) => {
          let providers = 0, claims = null, sites = 0;
          for (const site of parsed.sites) {
            const m = site.therapyMix[code];
            if (!m) continue;
            sites += 1;
            providers += m.providers;
            if (m.claims != null) claims = (claims || 0) + m.claims;
          }
          return { code, sites, providers, claims };
        }),
        zones: [...new Set(parsed.sites.map((s) => s.zone))].sort(),
        // What the file actually contained, column by column, and how many rows
        // carried a value in each one. Shown before committing, because a
        // column that is present and empty is invisible in the row count and
        // silently switches off whatever depends on it.
        audit: parsed.audit,
        warnings: parsed.warnings,
        preview: parsed.sites.slice(0, 25).map((s) => ({
          name: s.name, name_source: s.nameSource, addr: s.addr, city: s.city,
          zip: s.zip, zone: s.zone, tier: s.tier,
          n_providers: s.nProviders, n_ig: s.nIg, n_split: s.nSplit,
          dom_category: s.domCategory, is_new: !known.has(s.addrKey),
          therapy_mix: s.therapyMix,
        })),
        token: req.file.filename, // temp file name, reused by commit
      });
      // The file stays, because the commit reads it. src/tmpsweep.js removes
      // it if no commit ever comes.
    }
  }));

router.post('/import/commit', requireAuth, requirePermission('import'),
  upload.single('file'), wrap(async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Attach a spreadsheet.' });
    const preserveManual = req.body.preserve_manual !== 'false';
    const chosen = await chosenMapping(req);
    let parsed;
    try {
      parsed = await parseWorkbook(req.file.path, req.file.originalname, { mapping: chosen.mapping });
    } catch (e) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: e.message });
    }

    const stats = await db.tx(async (client) => {
      const s = { sitesCreated: 0, sitesUpdated: 0, providersCreated: 0, providersUpdated: 0 };
      // Which sites this file mentioned, so they can be stamped with the
      // batch once it has an id. Sites NOT in here keep whatever date they
      // had — a narrower code set must never look like a practice closing.
      const touched = [];

      // therapy lines, by code, so an import can attach rows to them
      const therapyIds = new Map(
        (await client.query('SELECT id, code FROM therapies')).rows.map((t) => [t.code, t.id])
      );
      const unknownTherapies = [...new Set(
        parsed.sites.flatMap((x) => x.providers.flatMap((pr) => (pr.therapies || []).map((t) => t.code)))
      )].filter((c) => c && !therapyIds.has(c));
      if (unknownTherapies.length) {
        parsed.warnings.push({
          kind: 'unknown_therapy',
          detail: `${unknownTherapies.join(', ')} — not set up as ${W().a_product}, so those rows were skipped`,
        });
      }

      // zones
      const zoneIds = new Map();
      for (const name of new Set(parsed.sites.map((x) => x.zone))) {
        const r = await client.query(
          `INSERT INTO zones (name) VALUES ($1)
           ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
          [name]
        );
        zoneIds.set(name, r.rows[0].id);
      }

      for (const site of parsed.sites) {
        const prior = await client.query(
          `SELECT id, tier, cadence_days, best_window, geo_source, name_verified, edited_fields
             FROM sites WHERE addr_key = $1`,
          [site.addrKey]
        );

        let siteId;
        if (prior.rows.length) {
          const p = prior.rows[0];
          siteId = p.id;
          // A person's corrections outrank the spreadsheet, and the fields
          // they own are named on the row. Tier, cadence and the visit window
          // were always the manager's and are not in the statement at all;
          // the name, the address and the phone number became correctable
          // later, so each one is a CASE guarded by edited_fields.
          //
          // `name_verified` is checked as well as the array for the name,
          // because it carried this job alone before edited_fields existed and a
          // caller confirming a name on the phone still sets it.
          const owned = new Set(preserveManual ? (p.edited_fields || []) : []);
          const keepName = owned.has('name') || (preserveManual && p.name_verified);
          const keepGeo = owned.has('lat') || owned.has('lng')
            || (preserveManual && p.geo_source === 'manual');
          await client.query(
            `UPDATE sites SET
               name = CASE WHEN $2 THEN name ELSE $3 END,
               name_source = CASE WHEN $2 THEN name_source ELSE $4 END,
               addr  = CASE WHEN $22 THEN addr  ELSE $5 END,
               city  = CASE WHEN $23 THEN city  ELSE $6 END,
               state = CASE WHEN $24 THEN state ELSE $7 END,
               zip   = CASE WHEN $25 THEN zip   ELSE $8 END,
               phone = CASE WHEN $26 THEN phone ELSE COALESCE($9, phone) END,
               lat = CASE WHEN $10 THEN lat ELSE $11 END,
               lng = CASE WHEN $10 THEN lng ELSE $12 END,
               geo_source = CASE WHEN $10 THEN geo_source ELSE $13 END,
               zone_id = $14,
               n_providers = $15, n_ig = $16, n_split = $17,
               dom_category = $18, top_orgs = $19, specialties = $20,
               therapy_mix = $21,
               updated_at = now()
             WHERE id = $1`,
            [siteId, keepName, site.name, site.nameSource,
             site.addr, site.city, site.state, site.zip, site.phone,
             keepGeo, site.lat, site.lng, site.geoSource,
             zoneIds.get(site.zone) || null,
             site.nProviders, site.nIg, site.nSplit, site.domCategory,
             JSON.stringify(site.topOrgs), JSON.stringify(site.specialties),
             JSON.stringify(site.therapyMix || {}),
             owned.has('addr'), owned.has('city'), owned.has('state'),
             owned.has('zip'), owned.has('phone')]
          );
          s.sitesUpdated++;
        } else {
          const ins = await client.query(
            `INSERT INTO sites (addr_key, name, name_source, name_verified, addr, city, state, zip,
               phone, lat, lng, geo_source, zone_id, tier, cadence_days,
               n_providers, n_ig, n_split, dom_category, top_orgs, specialties, therapy_mix)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
             RETURNING id`,
            [site.addrKey, site.name, site.nameSource, site.nameSource === 'account',
             site.addr, site.city, site.state, site.zip, site.phone,
             site.lat, site.lng, site.geoSource, zoneIds.get(site.zone) || null,
             site.tier, site.cadenceDays,
             site.nProviders, site.nIg, site.nSplit, site.domCategory,
             JSON.stringify(site.topOrgs), JSON.stringify(site.specialties),
             JSON.stringify(site.therapyMix || {})]
          );
          siteId = ins.rows[0].id;
          s.sitesCreated++;
        }
        touched.push(siteId);

        for (const p of site.providers) {
          const r = await client.query(
            `INSERT INTO providers (npi, site_id, name, credential, specialty, subspecialty,
                                    is_ig_relevant, sends_to_org, send_share, org_category)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             -- Volumes, shares and the therapy lines are always the file's.
             -- Who the person is, and whether they are still there, is not:
             -- the office knows that and the file is a year behind. Each of
             -- the four name fields yields to a correction, and a prescriber
             -- somebody took off by hand stays off rather than being switched
             -- back on by the next upload.
             --
             -- providers.edited_fields is the row being updated, so it is
             -- read unqualified here; EXCLUDED is the incoming row.
             ON CONFLICT (npi) DO UPDATE SET
               site_id = CASE WHEN providers.added_by_hand
                           OR 'site_id' = ANY (providers.edited_fields)
                         THEN providers.site_id ELSE EXCLUDED.site_id END,
               name = CASE WHEN 'name' = ANY (providers.edited_fields)
                      THEN providers.name ELSE EXCLUDED.name END,
               credential = CASE WHEN 'credential' = ANY (providers.edited_fields)
                            THEN providers.credential ELSE EXCLUDED.credential END,
               specialty = CASE WHEN 'specialty' = ANY (providers.edited_fields)
                           THEN providers.specialty ELSE EXCLUDED.specialty END,
               subspecialty = CASE WHEN 'subspecialty' = ANY (providers.edited_fields)
                              THEN providers.subspecialty ELSE EXCLUDED.subspecialty END,
               is_ig_relevant = CASE WHEN 'specialty' = ANY (providers.edited_fields)
                                  OR 'subspecialty' = ANY (providers.edited_fields)
                                THEN providers.is_ig_relevant ELSE EXCLUDED.is_ig_relevant END,
               sends_to_org = EXCLUDED.sends_to_org, send_share = EXCLUDED.send_share,
               org_category = EXCLUDED.org_category,
               active = NOT providers.deactivated_by_hand,
               updated_at = now()
             RETURNING (xmax = 0) AS inserted`,
            [p.npi, siteId, p.name, p.credential, p.specialty, p.subspecialty,
             p.isIg, p.sendsTo, p.sendShare, p.orgCategory]
          );
          if (r.rows[0].inserted) s.providersCreated++; else s.providersUpdated++;

          // Which therapy lines this provider is on. A re-import of one line's
          // sheet must not wipe the others, so rows are upserted per therapy
          // and only the lines present in this file are touched.
          for (const t of (p.therapies || [])) {
            if (!t.code || !therapyIds.has(t.code)) continue;
            const ptr = await client.query(
              `INSERT INTO provider_therapies
                 (provider_id, therapy_id, claims, patients, sends_to_org,
                  send_share, org_category, source, updated_at)
               SELECT id, $2, $3, $4, $5, $6, $7, $8, now() FROM providers WHERE npi = $1
               -- Volumes are always the file's: nobody at a front desk knows
               -- their own claim count. Where the line goes is the opposite —
               -- the file is a quarter or more behind and a rep was told this
               -- morning — so a hand-set destination stands and the import
               -- leaves it alone. Same rule as providers.edited_fields above.
               ON CONFLICT (provider_id, therapy_id) DO UPDATE SET
                 claims = EXCLUDED.claims, patients = EXCLUDED.patients,
                 sends_to_org = CASE WHEN provider_therapies.set_by_hand
                                THEN provider_therapies.sends_to_org
                                ELSE EXCLUDED.sends_to_org END,
                 send_share = CASE WHEN provider_therapies.set_by_hand
                              THEN provider_therapies.send_share
                              ELSE EXCLUDED.send_share END,
                 org_category = CASE WHEN provider_therapies.set_by_hand
                                THEN provider_therapies.org_category
                                ELSE EXCLUDED.org_category END,
                 source = EXCLUDED.source,
                 updated_at = now()
               RETURNING set_by_hand AS kept_by_hand`,
              [p.npi, therapyIds.get(t.code), t.claims, t.patients,
               t.sendsTo, t.sendShare, t.orgCategory, t.source || parsed.filename]
            );
            s.therapyRows = (s.therapyRows || 0) + 1;
            // Worth reporting back: a file that silently loses to twenty hand
            // corrections looks like it did nothing, and the person who
            // uploaded it should be told why.
            const kept = ptr.rows[0];
            if (kept && kept.kept_by_hand) s.linesKeptByHand = (s.linesKeptByHand || 0) + 1;
          }
        }
      }

      const batch = await client.query(
        `INSERT INTO import_batches (filename, uploaded_by, row_count, sites_created,
            sites_updated, providers_created, providers_updated, skipped, warnings, audit)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [parsed.filename, req.user.id, parsed.rowCount, s.sitesCreated, s.sitesUpdated,
         s.providersCreated, s.providersUpdated, parsed.skipped,
         JSON.stringify(parsed.warnings),
         // Kept with the batch so that "why is the score zero for everything
         // from that file" is answerable months later without the file itself.
         JSON.stringify(parsed.audit || {})]
      );
      if (touched.length) {
        await client.query(
          `UPDATE sites SET last_seen_at = now(), last_seen_batch = $2
             WHERE id = ANY($1::int[])`,
          [touched, batch.rows[0].id]
        );
      }
      s.touched = touched;
      return s;
    });

    fs.unlink(req.file.path, () => {});
    const { touched, ...counts } = stats;

    // The columns that worked are offered again next time, so a list that
    // arrives in the same shape every month is mapped once.
    if (chosen.source === 'chosen') {
      await db.query(
        `INSERT INTO settings (key, value, updated_at) VALUES ('import_mapping', $1, now())
         ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`,
        [JSON.stringify(parsed.mapping || {})]
      );
    }

    // Rebuild each touched practice's summary from the database rather than
    // from the file that just landed. One therapy book only ever sees its own
    // line, so a file that writes what it saw would report a practice with
    // four IG prescribers and one on antibiotics as having one prescriber, on
    // antibiotics. The prescriber-line rows were always complete; this makes
    // the summary agree with them. See src/rollup.js.
    await siteRollup.rollup(touched);

    // New claim counts and new destinations mean new opportunity, and the
    // import screen is exactly where someone is waiting to see the effect.
    const re = await opportunity.recompute();
    res.json({ ok: true, ...counts, rescored: re.sites,
      winnable: re.winnable, warnings: parsed.warnings.length,
      // The same record that was stored with the batch. The person who just
      // committed is the one who needs to know a column came in empty, and
      // telling them now beats them finding out from the scores next month.
      audit: parsed.audit, notes: parsed.warnings });
  }));

// -------------------------------------------------------------- therapies ---
// The lines the pharmacy provides, what each is worth, and how much of the
// current list sits on it. The weight is the one number that decides whether a
// strong TPN practice outranks a thin IG one.

router.get('/therapies', requireAuth, wrap(async (req, res) => {
  const weights = await db.getSetting('therapy_weights', {});
  // One pass, grouped. This was three correlated subqueries per line, which
  // meant eight lines cost twenty-four scans of the whole prescriber table —
  // 380ms on a statewide import, and growing with every spreadsheet.
  const rows = await db.many(
    `SELECT t.id, t.code, t.name, t.label, t.abbr, t.aliases, t.markers, t.products,
            t.weight AS default_weight, t.weight, t.active, t.sort_order,
            COALESCE(agg.providers, 0) AS providers,
            COALESCE(agg.sites, 0)     AS sites,
            COALESCE(agg.claims, 0)    AS claims
       FROM therapies t
       LEFT JOIN (
         SELECT pt.therapy_id,
                count(*)::int                 AS providers,
                count(DISTINCT p.site_id)::int AS sites,
                sum(pt.claims)::int            AS claims
           FROM provider_therapies pt
           JOIN providers p ON p.id = pt.provider_id AND p.active
          GROUP BY pt.therapy_id
       ) agg ON agg.therapy_id = t.id
      ORDER BY t.sort_order, t.code`
  );
  res.json(rows.map((r) => ({
    ...r,
    // the saved override wins over the column default
    weight: Number(weights[r.code] ?? r.weight),
    overridden: Object.prototype.hasOwnProperty.call(weights, r.code),
  })));
}));

router.put('/therapies/weights', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    const body = req.body || {};
    const codes = new Set((await db.many('SELECT code FROM therapies')).map((t) => t.code));
    const next = {};
    for (const [code, raw] of Object.entries(body)) {
      if (!codes.has(code)) {
        return res.status(400).json({ error: `"${code}" is not ${W().a_product}.` });
      }
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 10) {
        return res.status(400).json({ error: `Weight for ${code} must be between 0 and 10.` });
      }
      next[code] = Math.round(n * 100) / 100;
    }
    const row = await db.one(
      `INSERT INTO settings (key, value, updated_at) VALUES ('therapy_weights', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()
       RETURNING key, value`,
      [JSON.stringify(next)]
    );
    // The opportunity roll-up is weighted per line, so a reprice changes it.
    // Done here rather than lazily, because the next thing a manager does
    // after saving weights is look at the ranking.
    const re = await opportunity.recompute();
    res.json({ ...row, rescored: re.sites });
  }));

// ------------------------------------------------------------ follow-ups ----
// Everything somebody owes somebody else, gathered from the screens that
// created it. Derived every time — see src/followups.js for why there is no
// table of items and no way to tick one off twice.

router.get('/followups', requireAuth, wrap(async (req, res) => {
  // A manager or an owner sees the whole board. Everybody else sees their own,
  // whatever they ask for: a rep has no business reading the caller's promises.
  const seesAll = auth.can(req.user.role, 'plan:read:all');
  const asked = req.query.user_id == null ? null : Number(req.query.user_id);
  const userId = seesAll
    ? (Number.isInteger(asked) ? asked : (req.query.mine === '1' ? req.user.id : null))
    : req.user.id;
  const horizon = Number(req.query.horizon);
  res.json(await followups.list({
    userId,
    // Items already handed to somebody are off the manager's list unless
    // they ask for them back.
    includeAssigned: req.query.assigned === '1',
    horizon: Number.isFinite(horizon) ? Math.min(Math.max(horizon, 1), 90) : undefined,
  }));
}));

router.post('/followups/assign', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const b = req.body || {};
    const keys = Array.isArray(b.item_keys) ? b.item_keys
      : (b.item_key ? [b.item_key] : []);
    if (!keys.length) return res.status(400).json({ error: 'Pick at least one follow-up.' });
    if (keys.length > 100) {
      return res.status(400).json({ error: 'That is more than one go. Try 100 or fewer.' });
    }

    const userId = b.user_id == null ? null : Number(b.user_id);
    if (userId !== null) {
      const who = await db.one('SELECT id, active FROM users WHERE id = $1', [userId]);
      if (!who || !who.active) return res.status(400).json({ error: 'No such person.' });
    }
    if (b.due && !isDateString(b.due)) {
      return res.status(400).json({ error: 'That due date is not a date.' });
    }

    const done = [];
    for (const k of keys) {
      done.push(await followups.assign(k, {
        userId, by: req.user.id, note: cleanText(b.note, 300) || null, due: b.due || null,
      }));
    }

    // Tell them. The whole point of handing a follow-up over is that a
    // different person is doing it, which does not work if that person is
    // never told — and until now it appeared in a strip on whichever screen
    // they happened to open next, which could be days.
    //
    // Not when a manager hands something to themselves, and not when the
    // "assign" is actually putting it back in the pool (user_id null).
    if (userId && userId !== req.user.id && done.length) {
      await notify.followupAssigned({
        userId,
        actorId: req.user.id,
        count: done.length,
        due: b.due || null,
        what: cleanText(b.note, 300) || null,
      }).catch((e) => console.error('followup notice:', e.message));
    }
    res.json({ assigned: done.length, user_id: userId });
  }));

// The introduction has gone out. Recorded rather than inferred: without this
// the app cannot tell a practice nobody has written to from one that was
// written to twice last week.
router.post('/intro-email/:siteId/sent', requireAuth, requirePermission('sites:read'),
  wrap(async (req, res) => {
    const id = Number(req.params.siteId);
    if (!Number.isInteger(id)) return res.status(400).json({ error: `No such ${W().office}.` });
    const r = await db.query(
      `UPDATE sites SET intro_emailed_at = now(), intro_emailed_by = $2
        WHERE id = $1 AND active`,
      [id, req.user.id],
    );
    if (!r.rowCount) return res.status(404).json({ error: `No such ${W().office}.` });
    res.json({ ok: true, site_id: id });
  }));

// -------------------------------------------------------------- clusters ----
// The groups of practices close enough together to be driven as one piece of a
// day. See src/clusters.js for the grouping and src/clustering.js for why the
// ids have to stay still.

router.get('/clusters', requireAuth, requirePermission('sites:read'),
  wrap(async (req, res) => {
    // How far back "visited" counts for the colour of a circle. A month is the
    // default because that is the window the Map's own legend talks in.
    const since = isDateString(req.query.since) ? req.query.since : null;
    const [rows, cfg, geo] = await Promise.all([
      clustering.all({ visitedSince: since }),
      clustering.settings(),
      clustering.geoQuality(),
    ]);
    res.json({
      clusters: rows,
      settings: cfg,
      // The Map says plainly when the circles are drawn on ZIP centroids
      // rather than street addresses, because clusters built on those are
      // ZIP codes with a circle round them and will not save anybody a mile.
      geo,
      since,
    });
  }));

router.post('/clusters/rebuild', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const b = req.body || {};
    const num = (v, lo, hi) => {
      if (v === undefined || v === null || v === '') return undefined;
      const n = Number(v);
      if (!Number.isFinite(n) || n < lo || n > hi) {
        throw Object.assign(new Error('That is not a usable setting.'), { status: 400 });
      }
      return n;
    };
    const out = await clustering.rebuild({
      by: req.user.id,
      radius_mi: num(b.radius_mi, 0.1, 50),
      max_sites: num(b.max_sites, 2, 200),
      merge_mi: num(b.merge_mi, 0, 100),
    });
    res.json(out);
  }));

// ---------------------------------------------------------- the registry ----
//
// What the NPI registry says about where these practices are. Nothing here
// changes an address: it records a difference and a manager decides.
//
// Run in the background and polled, like the geocoder, because a 790-row
// provider list at two a second is seven minutes and an HTTP request that
// takes seven minutes is an HTTP request that times out.

let NPI_RUN = { running: false, started_at: null, by: null, tally: null, error: null };

router.get('/npi/status', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const counts = await db.one(
      `SELECT
         (SELECT count(*)::int FROM providers p JOIN sites s ON s.id = p.site_id
           WHERE p.active AND s.active AND p.npi IS NOT NULL AND p.npi <> '') AS providers,
         (SELECT count(DISTINCT npi)::int FROM npi_checks) AS checked,
         (SELECT count(*)::int FROM npi_checks
           WHERE verdict = 'differs' AND resolved IS NULL) AS open_diffs,
         (SELECT count(*)::int FROM npi_checks WHERE verdict = 'error') AS errors,
         (SELECT max(checked_at) FROM npi_checks) AS last_checked`
    );
    res.json({ ...NPI_RUN, ...counts });
  }));

router.post('/npi/run', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    if (NPI_RUN.running) return res.status(409).json({ error: 'It is already running.' });
    const limit = Math.min(2000, Math.max(1, Number((req.body || {}).limit) || 500));
    NPI_RUN = {
      running: true, started_at: new Date().toISOString(), by: req.user.id,
      tally: null, error: null,
    };
    // Fire and forget. The screen polls /npi/status, the same way it polls
    // the geocoder, and a failure in here must never take the server with it.
    npi.run({ store: db, limit })
      .then((tally) => { NPI_RUN = { ...NPI_RUN, running: false, tally }; })
      .catch((e) => { NPI_RUN = { ...NPI_RUN, running: false, error: e.message }; });
    res.json({ started: true, limit });
  }));

// The differences, a practice at a time. One row per practice rather than
// per prescriber: a manager is deciding about a building, and six
// prescribers at one address filing the same other address is one question,
// not six.
router.get('/npi/diffs', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const rows = await db.many(
      `SELECT s.id AS site_id, s.name, s.addr, s.city, s.state, s.zip,
              c.reg_addr, c.reg_city, c.reg_state, c.reg_zip, c.reg_name,
              count(*)::int AS prescribers,
              array_agg(c.npi ORDER BY c.npi) AS npis,
              max(c.checked_at) AS checked_at
         FROM npi_checks c
         JOIN sites s ON s.id = c.site_id
        WHERE c.verdict = 'differs' AND c.resolved IS NULL AND s.active
        GROUP BY s.id, s.name, s.addr, s.city, s.state, s.zip,
                 c.reg_addr, c.reg_city, c.reg_state, c.reg_zip, c.reg_name
        ORDER BY count(*) DESC, s.name
        LIMIT 200`
    );
    res.json({ diffs: rows });
  }));

// A manager's answer to a difference: which address we are keeping.
//
// This records the decision and nothing else. When the manager takes the
// registry's address, the address itself is changed by PATCH /sites/:id —
// the one path every address edit in this app goes through, which marks the
// field as hand-owned so the next import cannot undo it, clears the
// "a caller says they are not there" flag, and re-places the practice
// because the old coordinates point at the old address. Writing the address
// a second way here would be a second path that has to be kept in step with
// that one, and it would not be.
//
// Clusters are NOT rebuilt here, on purpose. An accepted address moves a
// practice on the map and the clusters are built from where practices are —
// but a check that quietly reshuffled everybody's territory because a
// registry disagreed about a suite number would be the worst kind of
// helpful. The rebuild stays its own button, pressed once after a manager
// has accepted the addresses they mean to accept.
router.post('/npi/resolve', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const b = req.body || {};
    const siteId = Number(b.site_id);
    const take = String(b.take || '');
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return res.status(400).json({ error: `Which ${W().office}?` });
    }
    if (!['registry', 'ours'].includes(take)) {
      return res.status(400).json({ error: 'Take the registry\'s address or keep ours.' });
    }
    const npis = Array.isArray(b.npis) ? b.npis.map(String).slice(0, 200) : null;
    if (!npis || !npis.length) return res.status(400).json({ error: 'Which lookups?' });

    // Taking the registry's address means the address has to have already
    // changed. Checked rather than assumed: a client that resolved first and
    // then failed to save the edit would leave the question closed and the
    // address wrong, which is the one outcome worse than the difference.
    if (take === 'registry') {
      const row = await db.one(
        `SELECT c.reg_addr, s.addr
           FROM npi_checks c JOIN sites s ON s.id = c.site_id
          WHERE c.npi = ANY($1::text[]) AND c.site_id = $2 AND c.verdict = 'differs'
          LIMIT 1`,
        [npis, siteId]
      );
      if (!row || !row.reg_addr) {
        return res.status(400).json({ error: 'That lookup has no address to take.' });
      }
      if (normalizeAddress(row.addr) !== normalizeAddress(row.reg_addr)) {
        return res.status(409).json({
          error: `Change the ${W().office}'s address first, then mark this one settled.`,
        });
      }
    }

    const r = await db.query(
      `UPDATE npi_checks SET resolved = $3, resolved_at = now(), resolved_by = $4
        WHERE npi = ANY($1::text[]) AND site_id = $2`,
      [npis, siteId, take, req.user.id]
    );
    res.json({ ok: true, take, lookups: r.rowCount || 0 });
  }));

// ------------------------------------------------------------- geocoding ----
// Arrival detection needs street coordinates, and a fresh import only has ZIP
// centroids. This is the same work scripts/geocode-sites.js does, run from the
// manager screen so it does not need shell access on the host.

router.get('/geocode/status', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const s = geojob.state();
    // always a live count: a rep confirming an arrival also fixes a site's
    // coordinates, so a number cached when the last run started goes stale
    s.remaining_centroid = await geojob.countCentroid();
    res.json(s);
  }));

router.post('/geocode/run', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const all = req.body?.all === true;
    const rawLimit = Number(req.body?.limit);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 5000) : null;
    res.json(await geojob.start({ all, limit, startedBy: req.user.id }));
  }));

// Place one address, without saving anything.
//
// For the pharmacy's own position, which is not a site and so is not touched
// by the run above. Those coordinates are not decoration: the map centres on
// them, every route is measured out from them and back to them, and the day's
// mileage and drive time are worked out from that. A pin a quarter of a mile
// out quietly biases every route the app has ever built.
router.post('/geocode/address', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    const b = req.body || {};
    const addr = String(b.addr || '').trim();
    if (!addr) return res.status(400).json({ error: 'Give a street address to look up.' });
    let hit = null;
    try {
      hit = await geocode.geocodeOne(addr, String(b.city || '').trim(),
        String(b.state || '').trim(), String(b.zip || '').trim());
    } catch (e) {
      return res.status(502).json({
        error: 'Could not reach the address lookup service just now. Try again, '
          + 'or type the coordinates in by hand.',
      });
    }
    if (!hit) {
      return res.status(404).json({
        error: 'That address could not be placed. Check the spelling, or type the '
          + 'coordinates in by hand.',
      });
    }
    res.json(hit);
  }));

// ------------------------------------------- the first email to a practice ---
//
// The talk track's sibling: what gets sent to a practice nobody has been to
// yet. The wording is a setting a manager edits, the blanks are filled from
// what the app knows about the practice, and the paragraph about their therapy
// swaps to match the line they actually prescribe. See src/introemail.js.

router.get('/intro-email/template', requireAuth, wrap(async (req, res) => {
  // ?original=1 hands back the wording it came with, which is how "back to
  // the original" works without a second endpoint or a destructive reset.
  if (req.query.original) {
    return res.json({ template: introemail.DEFAULTS, is_default: true, fields: introemail.FIELDS });
  }
  const saved = await db.getSetting('intro_email', null);
  res.json({
    template: saved && Array.isArray(saved.blocks) ? saved : introemail.DEFAULTS,
    is_default: !(saved && Array.isArray(saved.blocks)),
    fields: introemail.FIELDS,
  });
}));

router.put('/intro-email/template', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    const b = req.body || {};
    if (!Array.isArray(b.blocks) || !b.blocks.length) {
      return res.status(400).json({ error: 'The email needs at least one section.' });
    }
    for (const block of b.blocks) {
      if (!block || typeof block.body !== 'string') {
        return res.status(400).json({ error: 'Every section needs some wording.' });
      }
    }
    if (typeof b.subject !== 'string' || !b.subject.trim()) {
      return res.status(400).json({ error: 'The email needs a subject line.' });
    }
    const value = {
      subject: b.subject.trim().slice(0, 200),
      blocks: b.blocks.slice(0, 12).map((x) => ({
        id: String(x.id || '').slice(0, 24) || null,
        title: String(x.title || '').slice(0, 80),
        body: String(x.body || '').slice(0, 4000),
        off: !!x.off,
      })),
      therapy_blocks: Object.fromEntries(
        Object.entries(b.therapy_blocks || {}).slice(0, 20)
          .map(([k, v]) => [String(k).slice(0, 24), String(v || '').slice(0, 2000)])
      ),
    };
    await db.query(
      `INSERT INTO settings (key, value, updated_at) VALUES ('intro_email', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify(value)]
    );
    res.json({ template: value });
  }));

// The email for one practice, built fresh each time so a change to the
// template or to what is known about the practice shows up immediately.
router.get('/intro-email/:siteId', requireAuth, requirePermission('sites:read'),
  wrap(async (req, res) => {
    const cfg = await scoringConfig();
    const site = await db.one(`SELECT * FROM (${SITE_SELECT}) s WHERE s.id = $1`,
      [Number(req.params.siteId)]);
    if (!site) return res.status(404).json({ error: `No such ${W().office}.` });
    const saved = await db.getSetting('intro_email', null);
    const built = introemail.build({
      site,
      base: await db.getSetting('base'),
      sender: { name: req.user.name, role: req.user.role },
      weights: (cfg && cfg.therapy_weights) || {},
      template: saved && Array.isArray(saved.blocks) ? saved : null,
    });
    res.json({
      ...built,
      site: { id: site.id, name: site.name, city: site.city, contact: site.referral_contact },
    });
  }));

// ---------------------------------------------- photographs of a practice ---
//
// Anyone signed in can add one, because the person standing outside the
// building with a phone is the rep, not the manager. Deleting is narrower:
// your own, or a manager's call.

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: photos.MAX_BYTES },
});

router.get('/sites/:id/photos', requireAuth, requirePermission('sites:read'),
  wrap(async (req, res) => {
    res.json({ photos: await photos.listFor(Number(req.params.id)) });
  }));

// The permission goes BEFORE the multer middleware on purpose. Checking
// after it means a refused upload has already had its bytes read into
// memory — up to the size limit, from anybody with an account — which is
// both wasteful and the wrong shape for a refusal. This had no check at
// all: the owner, who is read-only everywhere else, and intake, who never
// goes near a practice, could both put a picture on any site in the list.
router.post('/sites/:id/photos', requireAuth, requirePermission('contacts:write'),
  photoUpload.single('photo'),
  wrap(async (req, res) => {
    const siteId = Number(req.params.id);
    const site = await db.one('SELECT id FROM sites WHERE id = $1', [siteId]);
    if (!site) return res.status(404).json({ error: `No such ${W().office}.` });
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'No picture arrived.' });
    }
    // A caption is free text on a screen everybody sees, so it goes through
    // the same no-patient-details check as a visit note.
    const caption = String((req.body && req.body.caption) || '');
    const hit = nophi.check(caption);
    if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });

    const r = await photos.add({
      siteId,
      kind: String((req.body && req.body.kind) || ''),
      buf: req.file.buffer,
      caption,
      userId: req.user.id,
    });
    if (r.error) return res.status(400).json({ error: r.error });
    res.status(201).json({ photo: r.photo, photos: await photos.listFor(siteId) });
  }));

// The bytes. Fingerprinted by id and never changed once written, so it can be
// kept for as long as the browser likes — but private, because it is a
// customer's premises and a named person's card.
router.get('/photos/:id', requireAuth, requirePermission('sites:read'),
  wrap(async (req, res) => {
    const row = await photos.bytes(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'No such picture.' });
    res.set('Content-Type', row.mime)
      .set('Content-Length', String(row.byte_size))
      .set('Cache-Control', 'private, max-age=86400, immutable')
      .send(row.bytes);
  }));

router.delete('/photos/:id', requireAuth, wrap(async (req, res) => {
  const row = await photos.meta(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'No such picture.' });
  if (row.taken_by !== req.user.id && !auth.can(req.user.role, 'sites:write')) {
    return res.status(403).json({ error: 'That is not your picture to delete.' });
  }
  await photos.remove(row.id);
  res.json({ deleted: row.id, photos: await photos.listFor(row.site_id) });
}));

// ------------------------------------------------- taking history apart ----
//
// "Clear test data" wipes whole categories, which is right for a reset and
// wrong for the everyday case: one account somebody tested with, one route
// assigned to the wrong person. These take out a single entry, in two stages
// — archived first, deleted for good only if somebody asks twice. See
// src/archive.js.

router.get('/history', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    const kind = archive.KINDS.includes(String(req.query.kind)) ? String(req.query.kind) : null;
    res.json({
      items: await archive.recent({ kind, limit: Number(req.query.limit) || 40 }),
      archived: await archive.count(),
    });
  }));

router.post('/history/archive', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    const kind = String((req.body && req.body.kind) || '');
    const id = Number(req.body && req.body.id);
    if (!id) return res.status(400).json({ error: 'Which entry?' });
    const r = await archive.archive(kind, id, req.user.id,
      { force: Boolean(req.body && req.body.force) });
    // A refusal here is usually a warning, not a failure: a visit a referral
    // is credited to, a day the rep has already started. Those come back with
    // needs_confirm so the screen can ask once and send it again. The only
    // one that cannot be pushed past is a visit being written right now.
    if (r.error) {
      return res.status(r.code || 409).json({
        error: r.error,
        ...(r.needs_confirm ? { needs_confirm: true } : {}),
      });
    }
    res.json({ archived: r.item.id, items: await archive.recent({ limit: 40 }),
      archived_count: await archive.count() });
  }));

router.get('/archive', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    res.json({ items: await archive.list({ limit: Number(req.query.limit) || 100 }) });
  }));

router.post('/archive/:id/restore', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    const r = await archive.restore(Number(req.params.id));
    if (r.error) return res.status(r.code || 409).json({ error: r.error });
    res.json({ restored: r.restored, items: await archive.list() });
  }));

router.delete('/archive/:id', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    const r = await archive.destroy(Number(req.params.id));
    if (r.error) return res.status(404).json({ error: r.error });
    res.json({ deleted: r.deleted, items: await archive.list() });
  }));

// Everything, for good. Asks for the word rather than a tick box: this is the
// one action in the app with nothing behind it.
router.delete('/archive', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    if (String((req.body && req.body.confirm) || '').trim().toUpperCase() !== 'DELETE') {
      return res.status(400).json({ error: 'Type DELETE to empty the archive for good.' });
    }
    res.json(await archive.empty());
  }));

router.get('/import/history', requireAuth, requirePermission('import'), wrap(async (req, res) => {
  res.json(await db.many(
    `SELECT b.*, u.name AS uploaded_by_name FROM import_batches b
     LEFT JOIN users u ON u.id = b.uploaded_by ORDER BY b.created_at DESC LIMIT 20`
  ));
}));

// ----------------------------------------------------------------- users ---

router.get('/users', requireAuth, requirePermission('users:manage'), wrap(async (req, res) => {
  // People who have been removed are off this list by default. They are not
  // gone — the work they did still carries their name — but a list that only
  // ever grows stops being a list of who works here, which is the one thing
  // it is for. `?removed=1` is how you get them back.
  const removed = String(req.query.removed || '') === '1';
  res.json(await db.many(
    `SELECT id, email, name, role, active, auth_provider, created_at, last_login_at,
            removed_at, (invite_token IS NOT NULL) AS invite_pending,
            (password_hash IS NOT NULL) AS has_password
       FROM users
      WHERE removed_at IS ${removed ? 'NOT NULL' : 'NULL'}
      ORDER BY ${removed ? 'removed_at DESC' : 'role, name'}`
  ));
}));

// How many managers are left who could undo this. Removing or demoting the
// last one locks everybody out of People, Settings and the route builder, and
// there is no way back from inside the app.
async function otherActiveManagers(exceptId) {
  const r = await db.one(
    `SELECT count(*)::int n FROM users
      WHERE role = 'manager' AND active AND removed_at IS NULL AND id <> $1`,
    [exceptId]
  );
  return r.n;
}

// Take somebody off the app.
//
// Not a delete. Every visit, call, referral and debrief they made is the
// history of the business and is attributed to their name; removing the row
// would either take that with it or orphan it. So the row stays, marked, and
// they disappear from every list and every picker. Sessions end, alerts stop,
// and they cannot sign in. `restore` puts them back exactly as they were.
router.post('/users/:id/remove', requireAuth, requirePermission('users:manage'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (id === req.user.id) {
      return res.status(400).json({ error: 'You cannot remove your own account.' });
    }
    const who = await db.one(
      'SELECT id, name, role, active, removed_at FROM users WHERE id = $1', [id]);
    if (!who) return res.status(404).json({ error: 'No such person.' });
    if (who.removed_at) return res.json({ ok: true, already: true });
    if (who.role === 'manager' && !await otherActiveManagers(id)) {
      return res.status(400).json({
        error: 'That is the last manager. Make somebody else a manager first.',
      });
    }

    await db.tx(async (client) => {
      await client.query(
        `UPDATE users SET active = false, removed_at = now(), removed_by = $2
          WHERE id = $1`, [id, req.user.id]
      );
      // The phone they get alerts on may not be the company's, and nothing
      // else would ever take the subscription off it.
      await client.query('DELETE FROM push_subscriptions WHERE user_id = $1', [id]);
      // A session already open would otherwise keep working until it expired.
      await client.query(
        "DELETE FROM session WHERE (sess->'user'->>'id')::int = $1", [id]);
    });
    console.log(`[users] ${req.user.id} removed ${id} (${who.name})`);
    return res.json({ ok: true, name: who.name });
  }));

// And back again, as they were — same role, same history, same name on it.
router.post('/users/:id/restore', requireAuth, requirePermission('users:manage'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const who = await db.one(
      'SELECT id, name, removed_at FROM users WHERE id = $1', [id]);
    if (!who) return res.status(404).json({ error: 'No such person.' });
    if (!who.removed_at) return res.json({ ok: true, already: true });
    const row = await db.one(
      `UPDATE users SET active = true, removed_at = NULL, removed_by = NULL
        WHERE id = $1 RETURNING id, name, email, role, active,
              (password_hash IS NOT NULL) AS has_password`, [id]
    );
    console.log(`[users] ${req.user.id} restored ${id} (${who.name})`);
    // They can sign in again the moment this returns — unless they never set
    // a password, in which case they need a fresh invite link, and the People
    // tab will show that as a pending invite.
    return res.json({ ok: true, user: row });
  }));

router.post('/users', requireAuth, requirePermission('users:manage'), wrap(async (req, res) => {
  const { email, name, role } = req.body || {};
  const user = await auth.createUser({ email, name, role, invited: true });
  const base = `${req.protocol}://${req.get('host')}`;
  res.status(201).json({
    user: { id: user.id, email: user.email, name: user.name, role: user.role },
    invite_url: `${base}/invite?token=${user.invite_token}`,
  });
}));

router.patch('/users/:id', requireAuth, requirePermission('users:manage'), wrap(async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  if (id === req.user.id && b.active === false) {
    return res.status(400).json({ error: 'You cannot deactivate your own account.' });
  }
  // Nor change your own role. A manager who makes themselves the owner has
  // given themselves read-only access to the screens they administer and
  // cannot undo it, because undoing it needs users:manage. It is also the
  // shape of a privilege escalation if this role list ever grows: the person
  // who decides what you may do should not be you.
  if (id === req.user.id && b.role && b.role !== req.user.role) {
    return res.status(400).json({
      error: 'Ask another manager to change your own role.' });
  }
  if (b.role && !auth.ROLES.includes(b.role)) {
    return res.status(400).json({ error: `Role must be one of: ${auth.ROLES.join(', ')}` });
  }
  // A name reaches every screen in the app — visits, routes, conversations,
  // the dashboard. Blank or whitespace would put an empty space where a
  // person should be, everywhere at once.
  if (b.name !== undefined) {
    const clean = String(b.name || '').trim();
    if (!clean) return res.status(400).json({ error: 'A name cannot be empty.' });
    if (clean.length > 80) return res.status(400).json({ error: 'That name is too long.' });
    b.name = clean;
  }
  const before = await db.one('SELECT id, active, role FROM users WHERE id = $1', [id]);
  if (!before) return res.status(404).json({ error: 'No such user.' });
  // Demoting or disabling the last manager locks everybody out of People,
  // Settings and the route builder, and there is no way back from inside the
  // app. Same guard as removal, because it is the same mistake.
  const losingManager = before.role === 'manager'
    && ((b.role && b.role !== 'manager') || b.active === false);
  if (losingManager && !await otherActiveManagers(id)) {
    return res.status(400).json({
      error: 'That is the last manager. Make somebody else a manager first.',
    });
  }
  const leaving = before.active && b.active === false;
  // A deactivation ends that person's sessions. A role change does not, and
  // that is deliberate rather than an oversight: attachUser re-reads the user
  // row, so a demotion lands on the session they are already holding within
  // one request — they see the right screens immediately and keep whatever
  // they were in the middle of. Signing them out would be worse for them and
  // no better for us. test/gaps.sh pins that behaviour; it caught me
  // changing it here.

  const row = await db.tx(async (client) => {
    const { rows } = await client.query(
      `UPDATE users SET role = COALESCE($2, role), active = COALESCE($3, active),
              name = COALESCE($4, name)
       WHERE id = $1 RETURNING id, email, name, role, active`,
      [id, b.role || null, typeof b.active === 'boolean' ? b.active : null, b.name || null]
    );
    // Somebody who has left keeps buzzing otherwise. The subscription lives
    // in a browser on a phone that may not be the company's, it survives a
    // password change, and nothing else would ever remove it — so it goes in
    // the same transaction as the deactivation, not afterwards.
    if (leaving) {
      await client.query('DELETE FROM push_subscriptions WHERE user_id = $1', [id]);
    }
    return rows[0];
  });
  // Outside the transaction: the sessions table is the session store's, and
  // a delete that rolled back with the role change would leave somebody
  // signed out of an account that had not changed.
  let ended = 0;
  if (leaving) ended = await auth.endOtherSessions(id, null);
  res.json({ ...row, alerts_removed: leaving, sessions_ended: ended });
}));

// An invite link, or a sign-in reset. They are the same mechanism and very
// different acts, and this endpoint used to do the second while looking like
// the first.
//
// It minted a link for ANY active user — another manager, the owner — with no
// confirmation, no record, and the target's existing sessions still working.
// Whoever opened the link became that person. A manager who clicked the wrong
// row in the People table did that silently.
//
// So: an account with no password yet is an invite, as before. An account
// that already signs in is a reset, and a reset has to be asked for twice,
// ends every session that account has, and tells people it happened.
router.post('/users/:id/invite', requireAuth, requirePermission('users:manage'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const target = await db.one(
      'SELECT id, email, name, active, password_hash FROM users WHERE id = $1', [id]);
    if (!target || !target.active) return res.status(404).json({ error: 'No such user.' });

    // Your own password is changed with your own password, on the Account
    // screen. Routing it through here would be a way to set a password
    // without knowing the current one.
    if (target.id === req.user.id) {
      return res.status(400).json({
        error: 'Use Change password for your own account.' });
    }

    const isReset = !!target.password_hash;
    if (isReset && !(req.body && req.body.confirm === true)) {
      return res.status(409).json({
        needs_confirm: true,
        error: `${target.name} already signs in. A new link resets their `
          + 'password and signs them out everywhere.',
      });
    }

    const token = auth.newInviteToken();
    await db.query(
      `UPDATE users SET invite_token = $2, invite_expires = now() + interval '14 days',
              must_set_password = TRUE
        WHERE id = $1 AND active`,
      [id, token]
    );

    let ended = 0;
    if (isReset) {
      // Nobody keeps a session through a reset, including whoever the reset
      // is being done because of.
      ended = await auth.endOtherSessions(id, null);
      // Said out loud, to the person it happened to and to every other
      // manager. A reset nobody is told about is indistinguishable from a
      // takeover, and the person who did it should expect to be asked.
      try {
        await notify.push({
          user_id: id,
          actor_id: req.user.id,
          kind: 'signin_reset',
          title: 'Your sign-in was reset',
          body: `${req.user.name} issued a new sign-in link for your account. `
            + 'You have been signed out everywhere.',
        });
        const others = await db.many(
          `SELECT id FROM users WHERE active AND role = 'manager' AND id <> $1 AND id <> $2`,
          [req.user.id, id]);
        for (const m of others) {
          await notify.push({
            user_id: m.id,
            actor_id: req.user.id,
            kind: 'signin_reset',
            title: 'A sign-in was reset',
            body: `${req.user.name} reset the sign-in for ${target.name}.`,
          });
        }
      } catch (e) {
        // A notice that fails to send must not undo a reset somebody has
        // already been told is happening.
        console.error('signin_reset notice:', e.message);
      }
      console.log(`signin_reset: user ${id} reset by user ${req.user.id}, `
        + `${ended} session(s) ended`);
    }

    // APP_URL when it is set, because the Host header is whatever the client
    // sent and a link built from it can point at somewhere that is not us.
    const base = process.env.APP_URL && String(process.env.APP_URL).trim()
      ? String(process.env.APP_URL).trim().replace(/\/$/, '')
      : `${req.protocol}://${req.get('host')}`;
    res.json({
      invite_url: `${base}/invite?token=${token}`,
      reset: isReset,
      sessions_ended: ended,
    });
  }));

router.post('/password', requireAuth, wrap(async (req, res) => {
  const { current, next } = req.body || {};
  const me = await db.one('SELECT * FROM users WHERE id = $1', [req.user.id]);
  if (!await auth.verifyPassword(String(current || ''), me.password_hash)) {
    return res.status(400).json({ error: 'Current password is not right.' });
  }
  const hash = await auth.hashPassword(String(next || ''));
  await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [me.id, hash]);
  // The reason most people change a password is that they think somebody
  // else has it. That person's cookie went on working until it expired.
  const ended = await auth.endOtherSessions(me.id, req.sessionID);
  res.json({ ok: true, other_sessions_ended: ended });
}));

// -------------------------------------------------------------- settings ---

router.get('/settings', requireAuth, requirePermission('settings:write'), wrap(async (req, res) => {
  res.json(await db.many('SELECT key, value, updated_at FROM settings ORDER BY key'));
}));

// The map background.
//
// Checked here rather than trusted, because a tile address that is almost
// right fails as a map full of broken squares, and the person who typed it
// will be looking at the Map tab wondering what they broke. A URL without
// {z}/{x}/{y} in it is not a tile address at all, and one served over plain
// http is blocked by the browser on an https page and shows as nothing.
// The credit line is drawn onto the map as markup, not as text — every
// provider's terms want their name to be a link. That makes this field the one
// place in the app where something typed into a form reaches another person's
// page as HTML, and it is shown to everybody signed in, not just whoever typed
// it. A manager account is powerful but it is not meant to be a way to run
// script in a rep's browser.
//
// So: links to https addresses survive, as links, and everything else becomes
// the plain text it looks like.
function safeAttribution(raw) {
  // &copy; is the one entity worth keeping — it is in every provider's
  // required wording — so it becomes the character before anything is escaped.
  const text = String(raw || '').slice(0, 300)
    .replace(/&copy;/gi, '©')
    .replace(/&amp;/gi, '&');
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const link = /<a\s[^>]*href\s*=\s*["'](https:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const out = [];
  let last = 0;
  let m = link.exec(text);
  while (m) {
    out.push(esc(text.slice(last, m.index)));
    const label = esc(m[2].replace(/<[^>]*>/g, '').trim());
    if (label) {
      out.push(`<a href="${esc(m[1])}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    }
    last = link.lastIndex;
    m = link.exec(text);
  }
  out.push(esc(text.slice(last)));
  return out.join('').trim();
}

// Where the pharmacy is.
//
// These coordinates are load-bearing in a way the address text is not: the map
// centres on them, every route is measured out from them and back, and the
// day's mileage and drive time come out of that. So a save that would leave
// them missing or absurd is refused rather than quietly accepted — and the
// existing values are kept for anything the form did not send, so editing the
// address cannot wipe the position.
async function checkBaseSetting(body) {
  const now = await db.getSetting('base', {});
  const b = body || {};
  const text = (k, max = 120) => {
    const v = b[k] === undefined ? now[k] : b[k];
    return String(v == null ? '' : v).trim().slice(0, max);
  };
  const addr = text('addr');
  if (!addr) return { error: 'The home base needs a street address.' };

  // A field that was not sent keeps what it had; a field somebody deliberately
  // emptied is an error, not a reason to quietly put the old value back. The
  // difference matters: clearing the latitude and typing a new longitude would
  // otherwise save half a move and look like it worked.
  const emptied = ['lat', 'lng'].filter(
    (k) => k in b && String(b[k] == null ? '' : b[k]).trim() === ''
  );
  if (emptied.length) {
    return {
      error: 'The home base needs both coordinates. Use "Find it from the address", '
        + 'or type them in.',
    };
  }
  const num = (k) => (k in b ? Number(b[k]) : Number(now[k]));
  const lat = num('lat');
  const lng = num('lng');
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { error: 'The home base needs coordinates. Use "Find it from the address", or type them in.' };
  }
  if (lat < -90 || lat > 90) return { error: 'Latitude has to be between -90 and 90.' };
  if (lng < -180 || lng > 180) return { error: 'Longitude has to be between -180 and 180.' };
  // Nought-nought is in the Atlantic, and is what an empty pair of boxes looks
  // like to a computer. It is never a pharmacy.
  if (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01) {
    return { error: 'Those coordinates point at the middle of the ocean. Check them.' };
  }

  return {
    value: {
      ...now,
      name: text('name') || now.name,
      short: text('short', 40) || now.short,
      addr,
      city: text('city'),
      state: text('state', 2).toUpperCase(),
      zip: text('zip', 10),
      phone: text('phone', 30),
      lat,
      lng,
    },
  };
}

function checkMapSetting(body) {
  const url = String((body && body.tile_url) || '').trim();
  if (!url) return { value: { tile_url: '', attribution: '' } };   // back to the free one
  if (!/^https:\/\//i.test(url)) {
    return { error: 'The address has to start with https:// — anything else is blocked on a secure page.' };
  }
  for (const part of ['{z}', '{x}', '{y}']) {
    if (!url.includes(part)) {
      return { error: `A tile address needs ${part} in it. Copy the one your map provider shows, whole.` };
    }
  }
  if (url.length > 500) return { error: 'That address is too long to be right.' };
  return {
    value: {
      tile_url: url,
      attribution: safeAttribution(body && body.attribution),
      max_zoom: Math.max(1, Math.min(22, Number(body && body.max_zoom) || 19)),
    },
  };
}

router.put('/settings/:key', requireAuth, requirePermission('settings:write'), wrap(async (req, res) => {
  const key = req.params.key;
  if (!['base', 'scoring', 'geofence', 'map', 'routing'].includes(key)) {
    return res.status(400).json({ error: 'Unknown setting.' });
  }
  if (key === 'routing') {
    const n = Number(req.body && req.body.long_day_miles);
    if (!Number.isFinite(n) || n < 20 || n > 1000) {
      return res.status(400).json({ error: 'A long day has to be between 20 and 1000 miles.' });
    }
    req.body = { ...(await db.getSetting('routing', {})), long_day_miles: Math.round(n) };
  }
  if (key === 'map') {
    const { error, value } = checkMapSetting(req.body);
    if (error) return res.status(400).json({ error });
    req.body = value;
  }
  if (key === 'base') {
    const { error, value } = await checkBaseSetting(req.body);
    if (error) return res.status(400).json({ error });
    req.body = value;
  }
  const row = await db.one(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1,$2,now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
     RETURNING key, value`,
    [key, JSON.stringify(req.body)]
  );
  // The company name is how the score recognises our own business.
  if (key === 'base') await require('../account').load();
  res.json(row);
}));

module.exports = router;
