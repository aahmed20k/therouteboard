// Territory zones.
//
// The thing being tested is not the geometry — it is whether a rep can read
// the answer. A zone name has to say where the zone is, and two zones must
// never be called the same thing.

const { assignZones, countyOf } = require('../src/zones');

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  if (got === want) { console.log(`ok    ${label.padEnd(56)} ${got}`); pass += 1; }
  else { console.log(`FAIL  ${label.padEnd(56)} got ${got} want ${want}`); fail += 1; }
};
const yes = (label, got) => eq(label, !!got, true);

/** zipInfo the way the importer builds it. */
const info = (rows) => new Map(rows.map(([zip, lat, lng, city, count]) => [
  zip, { lat, lng, city, count },
]));
const sizes = (m, zi) => {
  const out = new Map();
  for (const [zip, zone] of m) out.set(zone, (out.get(zone) || 0) + zi.get(zip).count);
  return out;
};

console.log('=== which county a ZIP is in ===');
{
  eq('a Monroe ZIP is Butler', countyOf('45050'), 'Butler');
  eq('downtown Cincinnati is Hamilton', countyOf('45202'), 'Hamilton');
  eq('Mason is Warren', countyOf('45040'), 'Warren');
  eq('a Kentucky ZIP works too', countyOf('41011'), 'Kenton');
  eq('and an Indiana one', countyOf('47025'), 'Dearborn');
  eq('a ZIP outside the table is unknown', countyOf('96910'), null);
  eq('and the rest of the country is covered', countyOf('90210'), 'Los Angeles');
  eq('so is nonsense', countyOf('abc'), null);
  eq('and nothing at all', countyOf(null), null);

  // 45431 straddles the Montgomery/Greene line. The ZIP alone says Montgomery;
  // a practice whose address says Beavercreek is in Greene, and the address is
  // the better evidence.
  eq('a straddling ZIP alone', countyOf('45431'), 'Montgomery');
  eq('but the town on the address wins', countyOf('45431', 'Beavercreek'), 'Greene');
  eq('a town that agrees changes nothing', countyOf('45431', 'Dayton'), 'Montgomery');
  eq('an unknown town changes nothing', countyOf('45202', 'Nowhere'), 'Hamilton');
}

console.log('\n=== a county that fits in one day is one zone ===');
{
  // Four Butler County ZIPs, twelve practices: a day's work, one zone, and the
  // name is just the county.
  const zi = info([
    ['45050', 39.44, -84.37, 'Monroe', 4],
    ['45011', 39.42, -84.56, 'Hamilton', 3],
    ['45013', 39.40, -84.60, 'Hamilton', 3],
    ['45014', 39.34, -84.56, 'Fairfield', 2],
  ]);
  const m = assignZones(zi);
  const z = sizes(m, zi);
  eq('one zone', z.size, 1);
  eq('named for the county', [...z.keys()][0], 'Butler Co');
  eq('holding everything', [...z.values()][0], 12);
}

console.log('\n=== "Co", because Hamilton is also a city ===');
{
  // Hamilton the city is in Butler County; Hamilton County is twenty miles
  // south. A zone called plain "Hamilton" could be either.
  const zi = info([['45011', 39.42, -84.56, 'Hamilton', 5]]);
  const name = [...sizes(assignZones(zi), zi).keys()][0];
  eq('the county zone says Co', name, 'Butler Co');
  yes('and never just the city name', name !== 'Hamilton');
}

console.log('\n=== counties are never mixed together ===');
{
  // Two ZIPs a few miles apart across the Butler/Warren line. Geographic
  // clustering would put them in one zone; the county line is the point.
  const zi = info([
    ['45050', 39.44, -84.37, 'Monroe', 6],
    ['45040', 39.33, -84.30, 'Mason', 6],
  ]);
  const m = assignZones(zi);
  eq('two zones', sizes(m, zi).size, 2);
  eq('Monroe is Butler', m.get('45050'), 'Butler Co');
  eq('Mason is Warren', m.get('45040'), 'Warren Co');
}

console.log('\n=== a county too big for one day splits by town ===');
{
  const zi = info([
    ['45050', 39.44, -84.37, 'Monroe', 14],
    ['45011', 39.42, -84.56, 'Hamilton', 14],
    ['45014', 39.34, -84.56, 'Fairfield', 14],
  ]);
  const m = assignZones(zi);
  const z = sizes(m, zi);
  eq('more than one zone', z.size, 2);
  yes('each one names its town', [...z.keys()].every((n) => /^Butler Co — \S/.test(n)));
  yes('and they are different names', new Set(z.keys()).size === z.size);
}

console.log('\n=== when every ZIP says the same town, a bearing instead ===');
{
  // Hamilton County: almost every ZIP has "Cincinnati" on it, so the town is
  // no help in telling two zones apart. Where in the county is.
  const zi = info([
    ['45240', 39.285, -84.529, 'Cincinnati', 12],  // north
    ['45246', 39.284, -84.474, 'Cincinnati', 12],  // north
    ['45230', 39.071, -84.376, 'Cincinnati', 12],  // south
    ['45255', 39.058, -84.340, 'Cincinnati', 12],  // south
  ]);
  const m = assignZones(zi);
  const z = sizes(m, zi);
  eq('it still splits', z.size, 2);
  yes('and no two zones share a name', new Set(z.keys()).size === z.size);
  yes('the names carry a bearing, not a number',
    [...z.keys()].every((n) => /north|south|east|west|central/.test(n)));
  yes('the northern ZIPs are together', m.get('45240') === m.get('45246'));
  yes('and so are the southern ones', m.get('45230') === m.get('45255'));
  yes('and the two are not the same zone', m.get('45240') !== m.get('45230'));
}

console.log('\n=== no four-stop leftovers ===');
{
  // Twenty-four practices used to come out as a zone of twenty and a zone of
  // four. Four stops is not a day, it is something a manager has to remember
  // to tack onto another zone.
  const zi = info([
    ['45050', 39.44, -84.37, 'Monroe', 8],
    ['45011', 39.42, -84.56, 'Hamilton', 8],
    ['45013', 39.40, -84.60, 'Hamilton', 4],
    ['45014', 39.34, -84.56, 'Fairfield', 4],
  ]);
  const z = sizes(assignZones(zi), zi);
  eq('one zone of twenty-four, not twenty and four', z.size, 1);
  eq('and it holds all of them', [...z.values()][0], 24);
}

console.log('\n=== a zone is never a sliver of another county ===');
{
  // Three whole counties, one of them small. A county with two practices is
  // still its own zone: it is an hour up the road and nothing else is near it.
  const zi = info([
    ['45202', 39.107, -84.502, 'Cincinnati', 18],
    ['45503', 39.945, -83.761, 'Springfield', 6],
    ['43078', 40.102, -83.750, 'Urbana', 2],
  ]);
  const m = assignZones(zi);
  const z = sizes(m, zi);
  eq('three zones', z.size, 3);
  eq('the small county keeps its own', m.get('43078'), 'Champaign Co');
  eq('and is not folded into the next one', z.get('Champaign Co'), 2);
}

console.log('\n=== outside the states the table covers ===');
{
  // A list from California gets no counties. It must still zone, by the old
  // city-based naming, rather than coming back unzoned.
  const zi = info([
    ['96910', 13.48, 144.75, 'Hagatna', 10],
    ['96950', 15.18, 145.75, 'Saipan', 10],
  ]);
  const m = assignZones(zi);
  const z = sizes(m, zi);
  eq('still two zones', z.size, 2);
  yes('named for their cities', [...z.keys()].sort().join('|') === 'Hagatna|Saipan');
  yes('and nothing claims a county', ![...z.keys()].some((n) => / Co\b/.test(n)));
}

console.log('\n=== a mixed list ===');
{
  // Half covered, half not. Both halves have to work, and nothing may be lost.
  const zi = info([
    ['45202', 39.107, -84.502, 'Cincinnati', 10],
    ['96910', 13.48, 144.75, 'Hagatna', 10],
  ]);
  const m = assignZones(zi);
  const z = sizes(m, zi);
  eq('two zones', z.size, 2);
  eq('every practice is in one', [...z.values()].reduce((a, b) => a + b, 0), 20);
  eq('the Ohio one by county', m.get('45202'), 'Hamilton Co');
  eq('the other by city', m.get('96910'), 'Hagatna');
}

console.log('\n=== the same list always zones the same way ===');
{
  const rows = [
    ['45202', 39.107, -84.502, 'Cincinnati', 9],
    ['45219', 39.127, -84.513, 'Cincinnati', 13],
    ['45236', 39.210, -84.395, 'Cincinnati', 8],
    ['45050', 39.44, -84.37, 'Monroe', 8],
    ['45040', 39.33, -84.30, 'Mason', 7],
  ];
  const a = assignZones(info(rows));
  const b = assignZones(info([...rows].reverse()));
  yes('order in the spreadsheet makes no difference',
    [...a.keys()].sort().every((k) => a.get(k) === b.get(k)));
}

console.log('\n=== nothing in, nothing out ===');
{
  eq('an empty list', assignZones(new Map()).size, 0);
}

console.log(`\npassed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
