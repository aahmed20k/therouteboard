// Therapy lines in the importer.
//
// The thing being protected here: a site with no IG prescribers but real TPN
// volume must survive the import with that volume attached. Before this, the
// only therapy signal was one IG flag, so such a site arrived looking empty.

// The clinician-flavoured lines these cases are written against.
require('./helpers/test-lines').use();
const os = require('os');
const path = require('path');
const { parseWorkbook } = require('../src/importer');
const { therapyApplies, THERAPY_MARKERS } = require('../src/normalize');
const fixture = require('./fixtures-book5');

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(56)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(56)} ${extra}`));
const eq = (l, got, want) =>
  (String(got) === String(want) ? ok(l, got) : bad(l, `got ${got} want ${want}`));
const yes = (l, cond, extra = '') => (cond ? ok(l, extra) : bad(l, extra));

(async () => {
  const BOOK5 = fixture.write(path.join(os.tmpdir(), `rb-book5-${process.pid}.xlsx`));

  console.log('=== which specialties count for which line ===');
  {
    yes('an allergist prescribes IG', therapyApplies('ig', 'Allergy & Immunology', '', false));
    yes('a family doctor does not', !therapyApplies('ig', 'Family Medicine', '', false));
    yes('a gastroenterologist prescribes TPN', therapyApplies('tpn', 'Gastroenterology', '', false));
    yes('an emergency doctor does not', !therapyApplies('tpn', 'Emergency Medicine', '', false));
    // volume beats the specialty guess: the source says they ordered it
    yes('unless the row carries claims', therapyApplies('tpn', 'Emergency Medicine', '', true));
    yes('a line with no markers accepts anyone', therapyApplies('madeup', 'Anything', '', false));
    yes('every seeded line has markers',
      ['ig', 'antiinf', 'tpn', 'abx', 'asthma', 'pulm', 'alpha1', 'neuro']
        .every((c) => Array.isArray(THERAPY_MARKERS[c]) && THERAPY_MARKERS[c].length));
  }

  console.log('\n=== a workbook with one sheet per therapy ===');
  {
    const r = await parseWorkbook(BOOK5, 'book5-like.xlsx');
    eq('five therapy sheets are read', r.sheets.length, 5);
    eq('and each is matched to its line',
      r.sheets.map((s) => s.therapy).join(','), 'ig,antiinf,tpn,asthma,pulm');
    eq('the read-me sheet is skipped, not fatal',
      r.warnings.filter((w) => w.kind === 'skipped_sheet').length, 1);
    eq('all five lines come through', r.therapies.join(','), 'antiinf,asthma,ig,pulm,tpn');
    eq('rows are counted across every sheet', r.rowCount, 10);

    const burnet = r.sites.find((s) => s.addrKey.startsWith('900 BURNET'));
    yes('a TPN-only site is kept', !!burnet);
    eq('with no IG prescribers at all', burnet.nIg, 0);
    eq('but its TPN volume attached', burnet.therapyMix.tpn.claims, 1030);
    eq('and both of its prescribers counted', burnet.therapyMix.tpn.providers, 2);

    // the ER doctor is on the TPN sheet with claims, so the specialty guess loses
    const er = burnet.providers.find((p) => p.npi === '6666666666');
    eq('a provider with volume counts whatever their specialty',
      er.therapies.map((t) => t.code).join(','), 'tpn');

    // the overlap that used to be silently dropped as a duplicate NPI
    const smith = r.sites.find((s) => s.addrKey.startsWith('400 SMITH'));
    const carol = smith.providers.find((p) => p.npi === '8888888888');
    eq('a provider on two sheets gets both lines',
      carol.therapies.map((t) => t.code).sort().join(','), 'asthma,pulm');
    eq('with the volume from the sheet that had it',
      carol.therapies.find((t) => t.code === 'asthma').claims, 180);
    eq('and nothing invented for the sheet that did not',
      carol.therapies.find((t) => t.code === 'pulm').claims, 'null');
    eq('that site is not double counted', smith.providers.length, 3);
    eq('its asthma claims add up', smith.therapyMix.asthma.claims, 500);

    // where the orders go today, per line, is what the pitch turns on
    const clyo = r.sites.find((s) => s.addrKey.startsWith('55 CLYO'));
    eq('the practice name comes from the office column', clyo.name, 'Sample Digestive Specialists');
    eq('a competitor is recorded against the line',
      clyo.providers[0].therapies[0].sendsTo, 'RIVAL ALPHA');
    eq('and classified', clyo.providers[0].therapies[0].orgCategory, 'rival');
    eq('a split is counted', clyo.therapyMix.antiinf.split, 1);
  }

  console.log('\n=== a sheet named after nothing in particular ===');
  {
    // a single ordinary list must still import, guessing IG from the specialty
    const XLSX = require('xlsx');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([
      { NPI: '1212121212', Name: 'Jones, Pat', Address: '12 Oak St', City: 'Mason',
        State: 'OH', Zip: '45040', Specialty: 'Rheumatology' },
      { NPI: '1313131313', Name: 'Khan, Sara', Address: '12 Oak St', City: 'Mason',
        State: 'OH', Zip: '45040', Specialty: 'Family Medicine' },
    ]), 'Sheet1');
    const f = path.join(os.tmpdir(), `rb-plain-${process.pid}.xlsx`);
    XLSX.writeFile(wb, f);
    const r = await parseWorkbook(f, 'plain.xlsx');
    eq('it imports', r.sites.length, 1);
    eq('the rheumatologist is IG-relevant', r.sites[0].nIg, 1);
    eq('and the mix falls back to IG', r.sites[0].therapyMix.ig.providers, 1);
    eq('no therapy is claimed from the sheet name', r.sheets[0].therapy, 'null');
  }

  console.log('\n=== scoring across therapy lines ===');
  {
    const scoring = require('../src/scoring');
    const base = {
      tier: 'B', cadence_days: 30, last_visit_at: null, dom_category: 'rival',
      n_providers: 6, n_ig: 0, n_split: 0, top_orgs: [],
    };
    const igOnly = { ...base, n_ig: 4, n_split: 1 };
    const viaMix = { ...base, therapy_mix: { ig: { providers: 4, split: 1 } } };
    eq('a mix of 4 IG scores the same as the old IG flag',
      scoring.score(viaMix), scoring.score(igOnly));

    // the case the whole change exists for
    const tpnOnly = { ...base, therapy_mix: { tpn: { providers: 4, split: 1 } } };
    const nothing = { ...base };
    yes('a TPN-only site beats a site with nothing on it',
      scoring.score(tpnOnly) > scoring.score(nothing),
      `${scoring.score(tpnOnly)} vs ${scoring.score(nothing)}`);
    eq('and it is not cut by the no-fit penalty',
      scoring.score(tpnOnly), scoring.score(viaMix));

    // weights
    const w = (weights) => scoring.score(tpnOnly, { therapy_weights: weights });
    yes('raising a line raises its sites', w({ tpn: 2 }) > w({}), `${w({ tpn: 2 })} vs ${w({})}`);
    yes('lowering it lowers them', w({ tpn: 0.5 }) < w({}), `${w({ tpn: 0.5 })} vs ${w({})}`);
    yes('a weight of zero drops the site to the no-fit floor',
      w({ tpn: 0 }) < w({}) / 2, `${w({ tpn: 0 })} vs ${w({})}`);
    yes('a weight on another line changes nothing', w({ abx: 5 }) === w({}));

    // volume
    const quiet = { ...base, therapy_mix: { tpn: { providers: 2, split: 0 } } };
    const busy = { ...base, therapy_mix: { tpn: { providers: 2, split: 0, claims: 900 } } };
    yes('claims lift a site above an identical one without them',
      scoring.score(busy) > scoring.score(quiet),
      `${scoring.score(busy)} vs ${scoring.score(quiet)}`);
    const huge = { ...base, therapy_mix: { tpn: { providers: 2, split: 0, claims: 999999 } } };
    yes('but the lift is capped, so one giant number cannot own the route',
      scoring.score(huge) < scoring.score(quiet) * 1.3,
      `${scoring.score(huge)} vs ${scoring.score(quiet)}`);

    // several lines at one address
    const multi = { ...base, therapy_mix: {
      ig: { providers: 2, split: 0 }, tpn: { providers: 3, split: 2, claims: 400 },
    } };
    yes('a site on two lines outscores the same site on one',
      scoring.score(multi) > scoring.score(viaMix),
      `${scoring.score(multi)} vs ${scoring.score(viaMix)}`);
    eq('and the rep is told which line to open with',
      scoring.leadTherapy(multi).code, 'tpn');
    eq('the lead follows the weights',
      scoring.leadTherapy(multi, { tpn: 0.1 }).code, 'ig');
    yes('a site with no lines has nothing to lead with',
      scoring.leadTherapy(nothing) === null);

    // wording
    yes('one line reads naturally',
      /^1 of 4 immunology contacts already split/.test(scoring.opportunityLine(viaMix)),
      scoring.opportunityLine(viaMix));
    yes('several lines are named with their volume',
      /3 nutrition \(400 claims\)/.test(scoring.opportunityLine(multi)),
      scoring.opportunityLine(multi));
    yes('a site whose only line is switched off says so',
      /no priority/.test(scoring.opportunityLine(tpnOnly, { tpn: 0 })),
      scoring.opportunityLine(tpnOnly, { tpn: 0 }));
    yes('a site with nothing we provide says that instead',
      /Nothing we provide/.test(scoring.opportunityLine(nothing)));

    // a malformed mix must not throw or silently score as huge
    for (const junk of [null, 'nonsense', [], { ig: null }, { ig: { providers: 'x' } }]) {
      const r = scoring.score({ ...base, therapy_mix: junk });
      yes(`a mix of ${JSON.stringify(junk)} is survivable`, Number.isFinite(r) && r >= 0, String(r));
    }
  }

  console.log(`\n────────────────────────────────\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);

})().catch((e) => { console.error(e); process.exit(1); });
