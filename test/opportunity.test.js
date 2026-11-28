// Who holds the business, and what a place is worth because of it.
//
// This is the half of the score that decides where a rep drives, so it is
// tested as a pure function against cases shaped like a real vendor export. Needs no database and no clock.
//
//   node test/opportunity.test.js

// The clinician-flavoured lines these cases are written against.
require('./helpers/test-lines').use();
const assert = require('assert');
const s = require('../src/scoring');

let PASS = 0, FAIL = 0;
const t = (label, fn) => {
  try { fn(); PASS++; console.log(`ok    ${label}`); }
  catch (e) { FAIL++; console.log(`FAIL  ${label}\n      ${e.message}`); }
};
const row = (claims, org, share, code = 'ig') => ({ claims, sends_to_org: org, send_share: share, code });

// ---- who holds it --------------------------------------------------------

t('an infusion company is a supplier, whatever it calls itself', () => {
  for (const o of ['RIVAL BRAVO HEALTH INC', 'RIVAL GOLF, INC.', 'RIVAL ALPHA', 'RIVAL OSCAR INFUSIONS, LLC',
    'RIVAL HOTEL INFUSION SERVICES 550, LLC', 'RIVAL JULIET HEALTH GROUP INC', 'RIVAL CHARLIE/SPECIALTY INFUSION',
    'RIVAL FOXTROT OH, LLC', 'RIVAL LIMA INFUSION SERVICES', "SAMPLE'S HOME INFUSION"]) {
    assert.strictEqual(s.holderClass(o, null), 'supplier', o);
  }
});

t('a health system is a hospital', () => {
  for (const o of ['EXAMPLE HEALTH SYSTEM DAYTON', 'UNIVERSITY OF EXAMPLE MEDICAL CENTER, LLC',
    'EXAMPLE VALLEY HOSPITAL', 'THE SAMPLE HOSPITAL OF CINCINNATI, OHIO',
    "CHILDREN'S HOSPITAL MEDICAL CENTER", 'EXAMPLE HEALTH SYSTEM H LLC']) {
    assert.strictEqual(s.holderClass(o, null), 'hospital', o);
  }
});

t('a practice sending to itself is infusing in-house', () => {
  assert.strictEqual(s.holderClass('SAMPLE GI INSTITUTE', 'Sample GI Institute'),
    'own_practice');
  assert.strictEqual(s.holderClass('SAMPLE ARTHRITIS AND ALLERGY CENTER LLC',
    'Sample Arthritis and Allergy Center'), 'own_practice');
});

t('and we are never a target', () => {
  assert.strictEqual(s.holderClass('ACME FIELD SERVICES', null), 'ours');
  assert.strictEqual(s.holderClass('OAKSTEAD SAMPLE ACME FIELD SERVICES', null), 'ours');
});

t('an imaging centre is not a supplier and not a hospital', () => {
  // 20 rows in the export name this, all at 13-ish claims. It must not be
  // mistaken for a competitor just because it is not a hospital.
  assert.strictEqual(s.holderClass('CINCINNATI PET SCAN', null), 'other_practice');
});

t('an unknown destination is neither credited nor condemned', () => {
  assert.strictEqual(s.holderClass('', null), 'unknown');
  assert.strictEqual(s.holderClass(null, 'Somewhere'), 'unknown');
});

t('a short practice name cannot swallow every destination', () => {
  // "TCHMA" is 5 characters; a careless substring test would make every
  // organisation containing those letters look like in-house infusion.
  assert.strictEqual(s.holderClass('RIVAL BRAVO HEALTH INC', 'TCHMA'), 'supplier');
  assert.strictEqual(s.holderClass('EXAMPLE HEALTH SYSTEM DAYTON', 'KH'), 'hospital');
});

// ---- what one prescriber is worth ----------------------------------------

t('a displaceable vendor beats a health system at the same volume', () => {
  const vendor = s.prescriberValue(row(400, 'RIVAL BRAVO HEALTH INC', 0.5));
  const system = s.prescriberValue(row(400, 'EXAMPLE HEALTH SYSTEM DAYTON', 0.5));
  assert.ok(vendor > system * 4, `${vendor} vs ${system}`);
});

t('and in-house infusion is worth least of all', () => {
  const own = s.prescriberValue(row(400, 'OHIO GI', 0.9), {}, 'Ohio GI');
  const hosp = s.prescriberValue(row(400, 'EXAMPLE HEALTH SYSTEM DAYTON', 0.9));
  assert.ok(own < hosp, `${own} vs ${hosp}`);
});

t('volume counts, but a 20x bigger prescriber is not worth 20 of the small one', () => {
  const big = s.prescriberValue(row(1000, 'RIVAL BRAVO HEALTH INC', 1));
  const small = s.prescriberValue(row(50, 'RIVAL BRAVO HEALTH INC', 1));
  assert.ok(big > small, 'bigger should be worth more');
  assert.ok(big < small * 3, `log scale broke: ${big} vs ${small}`);
});

t('splitting their business makes them easier', () => {
  const locked = s.prescriberValue(row(400, 'RIVAL BRAVO HEALTH INC', 1.0));
  const split = s.prescriberValue(row(400, 'RIVAL BRAVO HEALTH INC', 0.4));
  assert.ok(split > locked * 1.3, `${split} vs ${locked}`);
});

t('but a share built on a handful of claims is ignored', () => {
  // 13 claims and "100% of orders" is one claim away from 92%. Twenty rows
  // in the real export look exactly like this.
  const tiny = s.prescriberValue(row(13, 'RIVAL BRAVO HEALTH INC', 1.0));
  const tinySplit = s.prescriberValue(row(13, 'RIVAL BRAVO HEALTH INC', 0.3));
  assert.strictEqual(tiny, tinySplit, 'softness should be neutral below the claim floor');
});

t('a line weighted to zero is worth nothing, whoever holds it', () => {
  assert.strictEqual(s.prescriberValue(row(900, 'RIVAL BRAVO HEALTH INC', 0.3, 'tpn'), { tpn: 0 }), 0);
});

// ---- what a place is worth -----------------------------------------------

t('three displaceable prescribers beat a dozen behind a hospital contract', () => {
  const small = s.siteOpportunity(
    [row(300, 'RIVAL BRAVO HEALTH INC', 0.5), row(250, 'RIVAL ALPHA', 0.6), row(200, 'RIVAL GOLF', 0.4)],
    {}, 'Small Allergy');
  const big = s.siteOpportunity(
    Array.from({ length: 12 }, () => row(300, 'EXAMPLE HEALTH SYSTEM DAYTON', 0.9)),
    {}, 'Big Hospital Clinic');
  assert.ok(small.opportunity > big.opportunity,
    `3 winnable (${small.opportunity}) should beat 12 locked (${big.opportunity})`);
});

t('a place with nobody winnable still scores, just poorly', () => {
  const none = s.siteOpportunity(
    [row(300, 'EXAMPLE HEALTH SYSTEM DAYTON', 1), row(200, 'EXAMPLE VALLEY HOSPITAL', 1)], {}, 'X');
  assert.strictEqual(none.winnable, 0);
  assert.ok(none.opportunity > 0, 'hospitals do move, so not zero');
});

t('the roll-up takes the best handful, not everyone', () => {
  // Otherwise headcount comes back in through the sum: against the real
  // export the biggest group scored four times the next place purely for
  // having 76 prescribers in one ZIP.
  const eight = s.siteOpportunity(
    Array.from({ length: 8 }, () => row(300, 'RIVAL BRAVO HEALTH INC', 0.5)), {}, 'X');
  const eighty = s.siteOpportunity(
    Array.from({ length: 80 }, () => row(300, 'RIVAL BRAVO HEALTH INC', 0.5)), {}, 'X');
  assert.strictEqual(eight.opportunity, eighty.opportunity,
    'past the cut-off, more prescribers must not raise the score');
  assert.strictEqual(eighty.winnable, 80, 'though the count is still reported honestly');
});

t('it reports the mix, so the ranking can be explained', () => {
  const out = s.siteOpportunity([
    row(300, 'RIVAL BRAVO HEALTH INC', 0.5),
    row(300, 'EXAMPLE HEALTH SYSTEM DAYTON', 1),
    row(300, 'MY CLINIC', 1),
  ], {}, 'My Clinic');
  assert.deepStrictEqual(out.mix, { supplier: 1, hospital: 1, own_practice: 1 });
});

t('a practice already sending to us is not a target', () => {
  const ours = s.siteOpportunity([row(800, 'ACME FIELD SERVICES', 1)], {}, 'X');
  const theirs = s.siteOpportunity([row(800, 'RIVAL BRAVO HEALTH INC', 1)], {}, 'X');
  assert.ok(ours.opportunity < theirs.opportunity / 10,
    `${ours.opportunity} vs ${theirs.opportunity}`);
});

t('no prescribers at all is zero, not a crash', () => {
  const out = s.siteOpportunity([], {}, 'X');
  assert.strictEqual(out.opportunity, 0);
  assert.strictEqual(out.winnable, 0);
  assert.deepStrictEqual(out.mix, {});
});

// ---- how it lands in the score -------------------------------------------

t('a scored site uses the roll-up; an unscored one falls back to the old way', () => {
  const base = { tier: 'B', cadence_days: 30, last_visit_at: null, n_providers: 4, n_ig: 4,
    n_split: 2, dom_category: 'rival', therapy_mix: { ig: { providers: 4, split: 2 } } };
  const scoredHigh = s.score({ ...base, opportunity_score: 20 }, {});
  const scoredLow = s.score({ ...base, opportunity_score: 1 }, {});
  const legacy = s.score({ ...base, opportunity_score: null }, {});
  assert.ok(scoredHigh > scoredLow, 'more opportunity must score higher');
  assert.ok(legacy > 0, 'a site with no roll-up yet still scores');
});

t('a scored site with nothing winnable is pushed down, not deleted', () => {
  const base = { tier: 'A', cadence_days: 14, last_visit_at: null, n_providers: 9 };
  const nothing = s.score({ ...base, opportunity_score: 0 }, {});
  const something = s.score({ ...base, opportunity_score: 8 }, {});
  assert.ok(nothing > 0 && nothing < something / 3, `${nothing} vs ${something}`);
});

console.log(`\n────────────────────────────────\npassed ${PASS}   failed ${FAIL}`);
process.exit(FAIL ? 1 : 0);
