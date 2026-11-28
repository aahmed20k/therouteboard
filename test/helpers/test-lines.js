// The product lines and competitor words the test suites are written
// against: a specialty-infusion style set, because the synthetic contact list
// (test/fixtures-big.js) is a list of clinicians. Not the app's defaults —
// those are the sample company's, in src/lines.js and the migrations.
//
// Unit suites call use() to load them into the registries. The integration
// suites get the same set put into the database by scripts/seed-test.js.

const LINES = [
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

const COMPETITORS = {
  words: ['INFUSION', 'PHARMAC', 'HOME CARE', 'HOMECARE', 'SPECIALTY RX'],
};

function use() {
  require('../../src/lines').set(LINES);
  const orgs = require('../../src/orgs');
  orgs.set({ ...orgs.DEFAULTS, ...COMPETITORS });
}

module.exports = { LINES, COMPETITORS, use };
