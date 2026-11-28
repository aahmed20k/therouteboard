// Priority scoring and route ordering.
//
// The ordering itself — which practice to drive to in which order — lives in
// routeplan.js, because it is a solver and has nothing to do with scoring.
//
// Scoring lives on the server so every role sees the same number, and so the
// weights can be tuned from the settings table without a redeploy.
//
//   score = tier_value x staleness x modifiers
//
// Modifiers, in plain terms:
//   size      more prescribers on a line we provide = more to win, each line
//             counted at the weight the manager gives it
//   volume    the claims behind those prescribers, where the source gives them
//   winnable  share of those prescribers already splitting their business
//   opponent  who they send to now: a national rival is winnable on service,
//             a hospital site is a cost / site-of-care argument, an in-office
//             buy-and-bill setup is the hardest to move
//   fit       a site that prescribes nothing we provide is deprioritized, not
//             hidden
//
// Deliberately a transparent formula rather than a model: the rep has to be
// able to argue with it, and a number nobody trusts gets ignored.

// ---------------------------------------------------------------------------
// Who holds the business, and how hard it is to take.
//
// This replaces the old rival/hospital/practice categories, which were read
// off a column everyone assumed meant "current supplier". A vendor export of
// several hundred prescribers settled what it is: the organisation receiving the largest
// share of that prescriber's orders *on that therapy line*. The same doctor
// shows Rival Bravo Health for IG and a clinic for pulmonology, which is only
// possible if the column is per line and per destination.
//
// With that known, the grades below are the whole argument of the score:
//
//   supplier        another infusion company has it. A field rep can take
//                   this. It is the only category where a visit reliably
//                   changes anything.
//   other_practice  a different practice administers it. Hard, not hopeless.
//   hospital        the health system holds it, and the decision is in a
//                   contract rather than in the prescriber's hands. The
//                   owner says these do move, just rarely — hence 0.5 rather
//                   than writing them off. Revisit it with the dashboard's
//                   before/after referral figures once enough hospital
//                   visits have been logged to measure instead of guess.
//   own_practice    they infuse in-house and bill for it. You are not
//                   competing with a vendor, you are competing with their
//                   own revenue line.
//   ours            already sending to us. A visit here is retention, which
//                   is worth something, but it is not new business and it
//                   should not outrank a practice that has none of ours.
// Supplier is 1.0 — the reference, the business you can actually take. Every
// other grade is a fraction of it, and the gaps are wide on purpose.
//
// The first draft had hospital at 0.5 against supplier 1.4, which is only a
// 2.8x gap, and against the real export that produced a top fifteen in which
// four places had no winnable prescriber at all: eight hospital-held rows
// outweighed three supplier-held ones. Count beat quality. At these numbers
// that stops — a practice with three displaceable prescribers outranks one
// with a dozen locked behind a health system contract, which is the whole
// point of knowing who holds the business.
const routeplan = require('./routeplan');

const HOLDER_FACTOR = {
  supplier: 1.00,
  other_practice: 0.35,
  hospital: 0.15,
  own_practice: 0.10,
  ours: 0.03,
  unknown: 0.30,
};

const SUPPLIER_RE = /RIVAL (ALPHA|BRAVO|CHARLIE|DELTA|ECHO|FOXTROT|GOLF|HOTEL|INDIA|JULIET|KILO|LIMA|MIKE|NOVEMBER)|INFUSION|PHARMAC|HOME ?CARE|HOMECARE|SPECIALTY RX/;
const HOSPITAL_RE = /HOSPITAL|MEDICAL CENTER|HEALTH SYSTEM|REGIONAL MEDICAL|CHILDREN'?S|VAMC|CLINIC FOUNDATION/;
const OURS_RE = /ACME FIELD/;

const flat = (s) => String(s == null ? '' : s)
  .toUpperCase().replace(/\[[0-9]+\]/g, '')
  .replace(/[^A-Z0-9 ]/g, '').replace(/\s+/g, ' ').trim();

/**
 * Grade one destination. `here` is the practice we are looking at — if the
 * destination is the practice itself, they are infusing in-house.
 */
function holderClass(org, here) {
  const o = flat(org);
  if (!o) return 'unknown';
  if (OURS_RE.test(o)) return 'ours';
  if (SUPPLIER_RE.test(o)) return 'supplier';
  const h = flat(here);
  if (h && h.length > 4 && (o === h || o.includes(h) || h.includes(o))) return 'own_practice';
  if (HOSPITAL_RE.test(o)) return 'hospital';
  return 'other_practice';
}

// Below this many claims a share is arithmetic, not a fact: at 13 claims one
// claim makes an organisation "100% of orders". Twenty prescribers in the
// export read 100% to an imaging centre on exactly that basis.
const CLAIM_FLOOR = 30;

/**
 * One prescriber, on one line. Volume is logged because claims run from 1 to
 * 1,078 and the top tenth holds half of everything — linear, and a single
 * practice drowns the list.
 */
function prescriberValue(row, weights = {}, here = null) {
  const claims = Number(row.claims) || 0;
  const holder = row.holder || holderClass(row.sends_to_org, here);
  const share = Number(row.send_share);
  // 100% to one place -> 0.85; an even split -> 1.35. Neutral below the floor.
  const soft = Number.isFinite(share) && claims >= CLAIM_FLOOR
    ? 1 + (1 - Math.min(1, share)) * 0.7
    : 1;
  const w = weights[row.code] ?? 1;
  return Math.log10(Math.max(1, claims) + 1)
    * (HOLDER_FACTOR[holder] ?? HOLDER_FACTOR.unknown) * soft * w;
}

/**
 * Roll prescribers up to a place — the best handful, not all of them.
 *
 * Summing everyone reintroduces headcount through the back door: against the
 * real export, the largest group scored four times the next place purely for
 * having 76 prescribers in one ZIP. Taking the best eight brought that to
 * 1.8x and floated a two-prescriber allergy centre doing 2,534 claims into
 * the top five, which is the right answer — a visit reaches a coordinator
 * and a few physicians, not seventy-six.
 */
const ROLLUP_TOP_N = 8;

function siteOpportunity(rows, weights = {}, here = null) {
  const graded = (rows || []).map((r) => ({
    ...r,
    holder: r.holder || holderClass(r.sends_to_org, here),
    value: prescriberValue(r, weights, here),
  }));
  const best = [...graded].sort((a, b) => b.value - a.value).slice(0, ROLLUP_TOP_N);
  const mix = {};
  for (const g of graded) mix[g.holder] = (mix[g.holder] || 0) + 1;
  return {
    opportunity: Math.round(best.reduce((a, g) => a + g.value, 0) * 100) / 100,
    winnable: graded.filter((g) => g.holder === 'supplier').length,
    mix,
    graded,
  };
}

const DEFAULTS = {
  tier_value: { A: 100, B: 40, C: 10 },
  // What an opportunity point is worth against tier and staleness. Set so a
  // typical practice lands in the same range the old score produced, because
  // a manager who has learned to read 400-as-urgent should not have to
  // relearn the scale on top of everything else that changed.
  opportunity_weight: 0.10,
  cat_factor: { rival: 1.30, hospital: 1.15, practice: 0.85, unknown: 1.0 },
  size_weight: 0.03,
  winnable_weight: 0.6,
  // claims are a second size signal where a list gives them; bounded, because
  // the scales differ wildly between therapy lines
  volume_weight: 0.02,
  volume_cap: 10,
  volume_per: 100,
  no_ig_factor: 0.25,
  // per-line multipliers, e.g. { tpn: 1.5, antiinf: 0.8 }. Anything absent is
  // worth 1; a line set to 0 is one we are not chasing at all.
  therapy_weights: {},
  recent_referral_boost: 1.5,
  declined_factor: 0.3,
  closed_factor: 1.2,
  staleness_cap: 3,
};

const DAY = 86400000;

/**
 * What this site is worth across the therapy lines, given the manager's
 * weights. Returns zeros when the site has no therapy mix recorded, so a
 * caller can fall back to the old IG-only numbers rather than scoring a site
 * at nothing just because its mix has not been imported yet.
 */
function therapyProfile(site, weights = {}) {
  const raw = site && site.therapy_mix;
  const mix = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  let providers = 0, weighted = 0, split = 0, claims = 0;
  let lead = null, leadScore = -1;

  for (const [code, m] of Object.entries(mix)) {
    if (!m || typeof m !== 'object') continue;
    const w = Number(weights[code] ?? 1);
    if (!Number.isFinite(w) || w <= 0) continue;   // a line we are not chasing
    // therapy_mix is jsonb and can hold anything a hand edit or a bad import
    // put there; a stray string must not turn the whole score into NaN
    const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
    const p = num(m.providers);
    if (!p) continue;
    const cl = num(m.claims);
    providers += p;
    weighted += p * w;
    split += num(m.split) * w;
    claims += cl * w;
    // which line to lead the conversation with here
    const s = p * w + cl * w / 100;
    if (s > leadScore) { leadScore = s; lead = code; }
  }
  return { providers, weighted, split, claims, lead, lines: Object.keys(mix).length };
}

function daysSince(dateish) {
  if (!dateish) return null;
  const t = dateish instanceof Date ? dateish.getTime() : new Date(dateish).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.round((Date.now() - t) / DAY);
}

/**
 * @param {object} site  row from sites, plus last_visit_at, last_outcome, referrals_90
 * @param {object} cfg   contents of settings.scoring
 */
function score(site, cfg = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const tierValue = (c.tier_value || DEFAULTS.tier_value)[site.tier] ?? 10;
  const cadence = Math.max(1, site.cadence_days || 90);

  const d = daysSince(site.last_visit_at);
  let staleness;
  let mod = 1;
  if (d === null) {
    staleness = c.staleness_cap;
    mod *= 2; // never visited: work it while it is still a fresh name
  } else {
    staleness = Math.min(d / cadence, c.staleness_cap);
  }

  const nIg = Number(site.n_ig || 0);
  const nProv = Number(site.n_providers || 0);
  const nSplit = Number(site.n_split || 0);

  // Therapy lines where we have them; the IG flag where we do not, so a site
  // imported before therapies existed still scores the way it always did.
  // A recorded mix is authoritative, even when every line in it is weighted
  // to zero: that means "we are not chasing anything this site prescribes",
  // which is different from "we never imported its therapies".
  const t = therapyProfile(site, c.therapy_weights);
  const useMix = t.lines > 0;

  // The opportunity roll-up when it has been computed, which is whenever the
  // site has prescriber-line data. It already contains volume, who holds the
  // business and how hard they hold it, so none of those are applied again.
  const opp = site.opportunity_score == null ? null : Number(site.opportunity_score);

  if (opp != null) {
    mod *= 1 + opp * c.opportunity_weight;
    if (opp === 0) mod *= c.no_ig_factor;
  } else {
    // A site imported before any of this existed still scores the old way,
    // so an upgrade never silently reorders a territory that nobody has
    // re-imported yet.
    const size = useMix ? t.weighted : nIg;
    const splits = useMix ? t.split : nSplit;
    const base = useMix ? t.providers : (nIg || nProv);
    mod *= 1 + Math.min(size, 20) * c.size_weight;
    mod *= 1 + c.winnable_weight * (splits / Math.max(base, 1));
    if (useMix && t.claims > 0) {
      mod *= 1 + Math.min(t.claims / c.volume_per, c.volume_cap) * c.volume_weight;
    }
    mod *= (c.cat_factor || DEFAULTS.cat_factor)[site.dom_category] ?? 1;
    if (useMix ? t.providers === 0 : !nIg) mod *= c.no_ig_factor;
  }
  if (Number(site.referrals_90 || 0) > 0) mod *= c.recent_referral_boost;
  if (site.last_outcome === 'declined') mod *= c.declined_factor;
  if (site.last_outcome === 'closed') mod *= c.closed_factor;

  return Math.round(tierValue * staleness * mod);
}

function isOverdue(site) {
  const d = daysSince(site.last_visit_at);
  return d === null || d > (site.cadence_days || 90);
}

function whyNow(site) {
  const d = daysSince(site.last_visit_at);
  if (d === null) return { text: 'Never visited', overdue: true };
  const past = d - (site.cadence_days || 90);
  if (past > 0) {
    return {
      text: `${past} day${past === 1 ? '' : 's'} past its ${site.cadence_days}-day cadence`,
      overdue: true,
    };
  }
  return { text: `Last visit ${d}d ago · due in ${-past}d`, overdue: false };
}

// What a line is called when the rep reads it. Codes come from the therapies
// table; these are the short forms that fit in a sentence.
const THERAPY_LABEL = {
  ig: 'IG', antiinf: 'anti-inflammatory', tpn: 'TPN', abx: 'IV antibiotic',
  asthma: 'asthma biologic', pulm: 'pulmonology', alpha1: 'Alpha-1',
  neuro: 'neurology infusion',
};
const label = (code) => THERAPY_LABEL[code] || code;

// The lines at this practice that are actually being chased, biggest first.
//
// Same rule as therapyProfile: a line whose weight is zero or missing is one
// the manager has set to no priority, and it does not belong in a sentence
// about what is worth driving to. The summary used to read straight off
// therapy_mix instead, which went wrong twice at once — a practice with three
// IG prescribers and five on a line set to no priority opened with "5 asthma
// biologic (400 claims), 3 IG", leading on the thing nobody is chasing; and
// the splitters were counted over all five lines while the total came from
// the three being chased, so it finished "3 of 3 already split their
// business". Every prescriber here splits, said the numbers from two
// different populations in one sentence.
function chasedLines(site, weights) {
  const mix = (site && site.therapy_mix) || {};
  const w = weights || {};
  return Object.entries(mix)
    .filter(([code, m]) => {
      if (!m || Number(m.providers) <= 0) return false;
      const n = Number(w[code] ?? 1);
      return Number.isFinite(n) && n > 0;
    })
    .sort((a, b) => Number(b[1].providers) - Number(a[1].providers));
}

function opportunityLine(site, weights) {
  const t = therapyProfile(site, weights || {});
  const orgs = Array.isArray(site.top_orgs) ? site.top_orgs : [];
  const top = orgs[0];
  const who = top ? ` — mostly to ${titleOrg(top.org)}` : '';

  if (t.lines > 0 && t.providers === 0) {
    // Only the lines somebody actually prescribes here. A mix entry with no
    // prescribers on it is not something this practice "only prescribes".
    const off = Object.entries(site.therapy_mix || {})
      .filter(([, m]) => m && Number(m.providers) > 0)
      .map(([code]) => label(code));
    if (off.length) {
      return `Only prescribes ${off.join(', ')}, which `
        + `${off.length === 1 ? 'is' : 'are'} set to no priority right now`;
    }
    return 'Nothing we provide is prescribed here, on the lists we hold';
  }

  if (t.providers > 0) {
    const lines = chasedLines(site, weights);
    const one = lines.length === 1;
    const named = lines.map(([code, m]) => {
      const cl = Number(m.claims || 0);
      const noun = one ? ` prescriber${m.providers === 1 ? '' : 's'}` : '';
      return `${m.providers} ${label(code)}${noun}${cl ? ` (${cl.toLocaleString('en-US')} claims)` : ''}`;
    }).join(', ');
    // Counted over the same lines that were just named, so the two halves of
    // "N of M" are the same population.
    const split = lines.reduce((n, [, m]) => n + Number(m.split || 0), 0);
    const total = lines.reduce((n, [, m]) => n + Number(m.providers || 0), 0);
    if (!split) return `${named}, all sending 100% elsewhere${who}`;
    if (one) {
      return `${split} of ${named} already split their business${who}`;
    }
    return `${named} — ${split} of ${total} already split their business${who}`;
  }

  const nIg = Number(site.n_ig || 0);
  const nSplit = Number(site.n_split || 0);
  if (!nIg) return 'Nothing we provide is prescribed here, on the lists we hold';
  if (!nSplit) {
    return `${nIg} IG prescriber${nIg === 1 ? '' : 's'}, all sending 100% elsewhere${who}`;
  }
  return `${nSplit} of ${nIg} IG prescriber${nIg === 1 ? '' : 's'} already split their business${who}`;
}

// Which line to open the conversation with here, if any.
function leadTherapy(site, weights) {
  const t = therapyProfile(site, weights || {});
  return t.lead ? { code: t.lead, label: label(t.lead) } : null;
}

const PITCH = {
  rival: 'Head-to-head with a home-infusion competitor. Win on service: ask what went wrong on their last referral, then commit to a benefits-investigation turnaround and first-dose nursing.',
  hospital: 'Currently infusing at a hospital site. This is a cost and site-of-care argument, not a relationship one — bring the out-of-pocket comparison and check the payer\'s site-of-care policy.',
  practice: 'In-office or buy-and-bill. Hardest to move, since the practice earns margin on the drug. Usually only opens on payer pressure or when they hit chair capacity.',
  unknown: 'No destination on file. First job is finding out where these scripts actually go.',
};

function pitch(site, weights) {
  const t = therapyProfile(site, weights || {});
  if (t.lines > 0 && t.providers === 0) {
    return 'The only lines prescribed here are ones you have set to no priority.';
  }
  if (!t.providers && !Number(site.n_ig || 0)) {
    return 'Nobody here prescribes anything we provide, on the lists we hold. Worth a call before a drive.';
  }
  const base = PITCH[site.dom_category] || '';
  // Worth saying which line to open with only where there is a choice to make,
  // and the choice is between the lines being chased. t.lines counts every key
  // in the mix, deprioritised ones included, so this told a rep to "lead with
  // IG" at a practice where IG was the only line anybody was chasing.
  if (t.lead && chasedLines(site, weights).length > 1) {
    return `Lead with ${label(t.lead)}. ${base}`.trim();
  }
  return base;
}

function titleOrg(o) {
  return String(o == null ? '' : o)
    .toLowerCase()
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase())
    .replace(/\b(Llc|Inc|Ohio|Uc|Pet|Va|Pc)\b/g, (m) => m.toUpperCase());
}

// --- geometry ---------------------------------------------------------------
//
// Straight-line distance, turned into road miles and then into minutes. No
// routing API: this has to work on a laptop with no network and it has to
// answer a few thousand times a second while the solver works, which rules out
// a per-leg HTTP call.
//
// It used to be one multiplier and one speed: straight line × 1.25, then 29
// mph flat. Both parts were wrong in the same direction and the error showed up
// in the route order.
//
// The detour factor is not constant. A two-mile hop across Norwood is a grid
// of lights, one-ways and a hill, and the road is half again as long as the
// crow flies. A twenty-mile run up I-75 is almost a straight line. So the
// factor starts near 1.45 and falls toward 1.18 as the trip gets longer.
//
// The speed is not constant either, and this is the one that changed the
// routes. Thirteen miles an hour is what a short town hop averages once you
// count the lights and finding somewhere to park; sixty is what the interstate
// does. Calling both of them 29 made a cluster of six short hops look cheaper
// than one highway leg when in real minutes it is dearer — so the old order
// would work a tight cluster late in the day and pay for it in the morning.
//
// Checked against drives this territory actually does:
//
//   Fairfield → downtown Cincinnati      ~22 road mi   model 28 min   real 25-30
//   Fairfield → Dayton                   ~38 road mi   model 42 min   real 38-45
//   Norwood → Blue Ash                    ~8 road mi   model 14 min   real 13-16
//   Downtown → Clifton                  ~2.1 road mi   model  6 min   real 6-9
//
// Still an estimate — it knows nothing about rush hour, roadworks or the one
// left turn that takes four minutes. It is a far better estimate than a flat
// 29, and it is the number the route order is now chosen on.
const CITY_MPH = 11;   // a short hop, door to door, lights and parking in
const HWY_MPH = 62;    // what a long leg settles at on the interstate
const SPEED_HALF = 10; // miles at which the speed is halfway between the two
const DETOUR_LONG = 1.18;
const DETOUR_EXTRA = 0.30;
const DETOUR_HALF = 2.5;

function miles(a, b) {
  const R = 3958.8, tr = Math.PI / 180;
  const dLat = (b.lat - a.lat) * tr, dLng = (b.lng - a.lng) * tr;
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * tr) * Math.cos(b.lat * tr) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

const roadMiles = (a, b) => {
  const d = miles(a, b);
  return d * (DETOUR_LONG + DETOUR_EXTRA / (1 + d / DETOUR_HALF));
};

/** Average speed over a trip of this many road miles. */
const mphFor = (road) => CITY_MPH
  + (HWY_MPH - CITY_MPH) * (road / (road + SPEED_HALF));

/**
 * Minutes behind the wheel, unrounded.
 *
 * This is what the route solver minimises, so it must not be rounded or
 * floored: a cost function that reports whole minutes makes thousands of
 * different orders tie at the same number, and a floor of three minutes makes
 * every short hop cost the same as every other, which is exactly the
 * information the solver needs to tell them apart.
 */
function driveMinutesExact(a, b) {
  const road = roadMiles(a, b);
  if (!(road > 0)) return 0;
  return (road / mphFor(road)) * 60;
}

/** The same thing, rounded, for showing a person. */
const driveMinutes = (a, b) => Math.max(3, Math.round(driveMinutesExact(a, b)));

/**
 * The quickest round trip from the pharmacy through these practices and back.
 *
 * Quickest, not shortest. The solver used to minimise road miles, which is the
 * same answer only if every mile takes the same time — and it does not. Six
 * short hops across town and one run up the interstate can be the same
 * distance and twenty minutes apart, and the rep's day is made of minutes, not
 * miles. So minutes is the cost. The miles are still reported; they are just
 * not what the order is chosen on.
 *
 * Exact up to eleven stops, near-exact above — see routeplan.js. A practice
 * with no coordinates cannot be placed by distance, so it goes on the end
 * rather than being dropped: it is a real stop and the rep can still drive to
 * it from the address.
 */
// `endAt` null means the day ends where it began. Pass scoring.OPEN for a day
// that ends at its last stop, which is what a rep's day does.
function orderRoute(base, sites, endAt = null) {
  const placed = sites.filter((s) => s.lat != null && s.lng != null);
  const unplaced = sites.filter((s) => s.lat == null || s.lng == null);
  return routeplan.shortest(base, placed, driveMinutesExact, { end: endAt })
    .concat(unplaced);
}

/**
 * The drives a day is made of.
 *
 * `back` is the drive from the last stop to wherever the day ends, and it is
 * null on an open day. A day is open by default now: the rep finishes at the
 * last practice and goes home from there, so the pharmacy is where the day
 * starts and nothing more. Pass `{ back: true }` for a day that really does
 * return — the schedule preview's figures are the same either way, but the
 * option exists so a caller has to say which it means.
 */
function routeLegs(base, orderedSites, options = {}) {
  const returns = options.back === true;
  const legs = [];
  let cur = base;
  for (const s of orderedSites) {
    if (s.lat == null || s.lng == null) { legs.push({ miles: null, minutes: null }); continue; }
    legs.push({ miles: roadMiles(cur, s), minutes: driveMinutes(cur, s) });
    cur = s;
  }
  const back = returns
    ? { miles: roadMiles(cur, base), minutes: driveMinutes(cur, base) }
    : null;
  const totalMiles = legs.reduce((a, l) => a + (l.miles || 0), 0) + (back ? back.miles : 0);
  const totalMinutes = legs.reduce((a, l) => a + (l.minutes || 0), 0)
    + (back ? back.minutes : 0);
  return { legs, back, totalMiles, totalMinutes };
}

module.exports = {
  DEFAULTS, score, isOverdue, whyNow, opportunityLine, pitch, titleOrg,
  therapyProfile, leadTherapy, THERAPY_LABEL,
  miles, roadMiles, driveMinutes, driveMinutesExact, mphFor,
  orderRoute, routeLegs, daysSince, OPEN: routeplan.OPEN,
  holderClass, prescriberValue, siteOpportunity, HOLDER_FACTOR, ROLLUP_TOP_N,
};
