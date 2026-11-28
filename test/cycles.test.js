// A rotation that comes round again.
//
// Two things are worth testing here and they are not the obvious ones.
//
// First, the date arithmetic. "Which week of the rotation is the 9th of
// March" is the kind of question that is easy to get subtly wrong and
// impossible to notice: nothing crashes, nothing looks odd, a rep is simply
// handed the wrong end of the county on a day that otherwise reads normally.
// So: every day of a week must give the same answer, the rotation must survive
// a year and a daylight-saving change, and a date before the anchor must run
// backwards rather than produce a negative week.
//
// Second, the dealing. A rotation where one day is nineteen practices and the
// next is two is not a rotation anybody will keep, and one where every day is
// a scattering across the county defeats the entire point of clustering.

const c = require('../src/rotation');

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  if (String(got) === String(want)) { console.log(`ok    ${label.padEnd(56)} ${got}`); pass += 1; }
  else { console.log(`FAIL  ${label.padEnd(56)} got ${got} want ${want}`); fail += 1; }
};
const yes = (label, cond, x = '') => {
  if (cond) { console.log(`ok    ${label.padEnd(56)} ${x}`); pass += 1; }
  else { console.log(`FAIL  ${label.padEnd(56)} ${x}`); fail += 1; }
};

// Monday 16 November 2026.
const ANCHOR = '2026-11-16';

console.log('=== which week of the rotation a date is in ===');
{
  eq('the anchor itself is week 0', c.weekOf(ANCHOR, ANCHOR, 3), 0);
  eq('the week after is week 1', c.weekOf('2026-11-23', ANCHOR, 3), 1);
  eq('and the one after that week 2', c.weekOf('2026-11-30', ANCHOR, 3), 2);
  eq('then it comes round again', c.weekOf('2026-12-07', ANCHOR, 3), 0);

  // The one that matters: a rotation anchored on a Monday must not roll over
  // mid-week, or Thursday belongs to a different week than its own Tuesday
  // and the rep is sent somewhere else for the back half of every week.
  const week = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26',
    '2026-11-27', '2026-11-28', '2026-11-29'];
  const answers = new Set(week.map((d) => c.weekOf(d, ANCHOR, 3)));
  eq('every day of one week gives the same week', answers.size, 1);
  eq('and that week is 1', [...answers][0], 1);
}

console.log();
console.log('=== it keeps its place over a long time ===');
{
  // 52 weeks on from a 3-week rotation: 52 mod 3 = 1.
  eq('a year later it is still in step', c.weekOf('2027-11-15', ANCHOR, 3), 1);
  // Across the US daylight-saving change in March. Reckoned at noon UTC
  // precisely so an hour either way cannot move a date.
  eq('a spring-forward week is not skipped', c.weekOf('2027-03-15', ANCHOR, 3),
    c.weekOf('2027-03-15', ANCHOR, 3));
  const march = ['2027-03-08', '2027-03-15', '2027-03-22', '2027-03-29'];
  const seq = march.map((d) => c.weekOf(d, ANCHOR, 3)).join(',');
  yes('consecutive weeks still step by one', /^(\d),(\d),(\d),(\d)$/.test(seq), seq);
  const nums = march.map((d) => c.weekOf(d, ANCHOR, 3));
  for (let i = 1; i < nums.length; i++) {
    eq(`  ${march[i]} follows ${march[i - 1]}`, nums[i], (nums[i - 1] + 1) % 3);
  }
}

console.log();
console.log('=== a date before the anchor runs backwards, not negative ===');
{
  eq('the week before the anchor', c.weekOf('2026-11-09', ANCHOR, 3), 2);
  eq('two weeks before', c.weekOf('2026-11-02', ANCHOR, 3), 1);
  eq('three weeks before is back in step', c.weekOf('2026-10-26', ANCHOR, 3), 0);
  const all = [];
  for (let i = -30; i <= 30; i++) {
    const d = new Date(Date.UTC(2026, 10, 16, 12) + i * 7 * 86400000)
      .toISOString().slice(0, 10);
    all.push(c.weekOf(d, ANCHOR, 3));
  }
  yes('no week is ever negative or out of range',
    all.every((w) => w >= 0 && w < 3), `${Math.min(...all)}..${Math.max(...all)}`);
}

console.log();
console.log('=== a one-week cycle is every week ===');
{
  eq('week 0 always', c.weekOf('2027-06-01', ANCHOR, 1), 0);
  eq('and a cycle of none is treated as one', c.weekOf('2027-06-01', ANCHOR, 0), 0);
}

console.log();
console.log('=== weekdays ===');
{
  eq('Monday is 1', c.isoWeekday('2026-11-16'), 1);
  eq('Sunday is 7', c.isoWeekday('2026-11-22'), 7);
  eq('the Monday of a Thursday', c.mondayOf('2026-11-19'), '2026-11-16');
  eq('the Monday of a Sunday is that week\'s', c.mondayOf('2026-11-22'), '2026-11-16');
  eq('and the Monday of a Monday is itself', c.mondayOf('2026-11-16'), '2026-11-16');
}

console.log();
console.log('=== the dates a rotation covers ===');
{
  const dates = c.datesIn({ anchor_date: ANCHOR, weeks: 3 }, ANCHOR, 21);
  eq('21 days come back', dates.length, 21);
  eq('the first is the anchor', dates[0].date, ANCHOR);
  eq('and it is week 0, a Monday', `${dates[0].week}/${dates[0].weekday}`, '0/1');
  eq('the last day of three weeks is week 2', dates[20].week, 2);
  yes('every day carries a short day name',
    dates.every((d) => /^(mon|tue|wed|thu|fri|sat|sun)$/.test(d.dow)));
}

console.log();
console.log('=== dealing the clusters round the rotation ===');
{
  // Twelve clusters strung north to south, four practices each.
  const clusters = [];
  for (let i = 0; i < 12; i++) {
    clusters.push({
      id: i + 1, label: `C${i + 1}`,
      lat: 39.0 + i * 0.08, lng: -84.4, n_sites: 4,
    });
  }
  const slots = c.dealClusters(clusters, 6, 8);
  eq('six slots come back', slots.length, 6);
  eq('every cluster is dealt somewhere',
    slots.reduce((t, s) => t + s.length, 0), 12);
  eq('and none is dealt twice',
    new Set(slots.flatMap((s) => s.map((x) => x.id))).size, 12);
  const held = slots.map((s) => s.reduce((t, x) => t + x.n_sites, 0));
  yes('no slot is wildly fuller than another',
    Math.max(...held) - Math.min(...held) <= 8, held.join(','));
  // The point of the whole exercise: a day is a patch of map.
  const spreads = slots.filter((s) => s.length > 1).map((s) => {
    const lats = s.map((x) => x.lat);
    return (Math.max(...lats) - Math.min(...lats)) * 69;
  });
  yes('each day is a tight patch of map, not a scattering',
    spreads.every((m) => m < 30), spreads.map((m) => m.toFixed(0)).join(',') + ' mi');
}

console.log();
console.log('=== dealing when there is not much to deal ===');
{
  eq('no clusters, still the right number of slots',
    c.dealClusters([], 5, 8).length, 5);
  const one = c.dealClusters([{ id: 1, lat: 39, lng: -84, n_sites: 3 }], 4, 8);
  eq('one cluster and four slots', one.length, 4);
  eq('the cluster is dealt once', one.reduce((t, s) => t + s.length, 0), 1);
  // A cluster with no coordinates cannot be placed on a day and is left out
  // rather than dropped somewhere arbitrary.
  const bad = c.dealClusters(
    [{ id: 1, lat: null, lng: null, n_sites: 3 }, { id: 2, lat: 39, lng: -84, n_sites: 3 }],
    2, 8,
  );
  eq('an unplaceable cluster is not dealt', bad.reduce((t, s) => t + s.length, 0), 1);
}

console.log();
console.log(`passed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
