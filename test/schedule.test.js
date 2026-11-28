// The schedule generator, as a pure function. No database, no clock: every
// test states today explicitly, so these cannot rot as the calendar moves.

const s = require('../src/schedule');

let pass = 0, fail = 0;
const ok = (label, extra = '') => (pass++, console.log(`ok    ${label.padEnd(56)} ${extra}`));
const bad = (label, extra = '') => (fail++, console.log(`FAIL  ${label.padEnd(56)} ${extra}`));
const eq = (label, got, want) =>
  (String(got) === String(want) ? ok(label, got) : bad(label, `got ${got} want ${want}`));
const yes = (label, cond, extra = '') => (cond ? ok(label, extra) : bad(label, extra));

const BASE = { lat: 39.3402, lng: -84.3998 };

// a small invented territory: three zones, eight sites
function sites(overrides = {}) {
  const mk = (id, zone, score, cadence, lat, lng, last = null) => ({
    id, name: `Site ${id}`, zone, score, cadence_days: cadence,
    last_visit_at: last, lat, lng, tier: 'B', n_ig: 3, city: 'Town',
  });
  return [
    mk(1, 'North', 900, 14, 39.50, -84.40),
    mk(2, 'North', 800, 14, 39.51, -84.41),
    mk(3, 'North', 700, 30, 39.52, -84.42),
    mk(4, 'South', 650, 14, 39.10, -84.40),
    mk(5, 'South', 600, 14, 39.11, -84.41),
    mk(6, 'South', 550, 30, 39.12, -84.42),
    mk(7, 'East', 500, 60, 39.30, -84.10),
    mk(8, 'East', 450, 60, 39.31, -84.11),
  ].map((x) => ({ ...x, ...(overrides[x.id] || {}) }));
}

console.log('=== working dates ===');
{
  // 2026-11-09 is a Monday
  const d = s.workingDates({ start: '2026-11-09', weeks: 2 });
  eq('two weeks of weekdays is ten days', d.length, 10);
  eq('starts on the start date', d[0], '2026-11-09');
  eq('ends on the second Friday', d[9], '2026-11-20');
  yes('no weekends slip in', d.every((x) => !['sat', 'sun'].includes(s.dayOfWeek(x))));

  const w = s.workingDates({ start: '2026-11-09', weeks: 1, days: ['tue', 'thu'] });
  eq('two chosen weekdays give two days', w.length, 2);
  eq('and they are the right ones', w.join(','), '2026-11-10,2026-11-12');

  const skipped = s.workingDates({ start: '2026-11-09', weeks: 1, skip: ['2026-11-11'] });
  eq('a skipped date is dropped', skipped.length, 4);
  yes('and it is the right one', !skipped.includes('2026-11-11'));

  eq('a weekend start still works', s.workingDates({ start: '2026-11-07', weeks: 1 }).length, 5);
  eq('26 weeks is about half a year of weekdays',
    s.workingDates({ start: '2026-11-09', weeks: 26 }).length, 130);
  // months out: the horizon must cross a year boundary cleanly
  const long = s.workingDates({ start: '2026-12-21', weeks: 4 });
  yes('a schedule can cross into the next year', long.includes('2027-01-01'), long[long.length - 1]);
}

console.log('\n=== date arithmetic ===');
{
  eq('adding days crosses a month', s.addDays('2026-11-30', 1), '2026-12-01');
  eq('adding days crosses a year', s.addDays('2026-12-31', 1), '2027-01-01');
  eq('leap day exists in 2028', s.addDays('2028-02-28', 1), '2028-02-29');
  eq('going backwards works', s.addDays('2026-01-01', -1), '2025-12-31');
  eq('days between is inclusive of direction', s.daysBetween('2026-11-09', '2026-11-16'), 7);
  eq('a Sunday is named', s.dayOfWeek('2026-11-08'), 'sun');
  // a date-only string must not shift a day either side of midnight
  eq('a date survives a round trip', s.fmtDay(s.parseDay('2026-03-08')), '2026-03-08');
  eq('and so does one in a DST changeover week', s.addDays('2026-03-07', 1), '2026-03-08');
  eq('a Date object normalises', s.asDay(new Date('2026-07-04T23:30:00Z')), '2026-07-04');
  eq('so does a timestamp string', s.asDay('2026-07-04 13:22:01+00'), '2026-07-04');
  eq('and junk becomes nothing', s.asDay('not a date'), 'null');
}

console.log('\n=== one zone a day ===');
{
  const r = s.buildSchedule(sites(), { start: '2026-11-09', weeks: 1, stopsPerDay: 3, today: '2026-11-09', base: BASE });
  yes('every day has a single zone',
    r.days.every((d) => !d.stops.length || new Set(d.stops.map((x) => x.zone)).size === 1));
  eq('the best zone goes first', r.days[0].zone, 'North');
  yes('the next day moves to another zone', r.days[1].zone !== 'North', r.days[1].zone);
}

console.log('\n=== cadence is respected ===');
{
  const r = s.buildSchedule(sites(), { start: '2026-11-09', weeks: 8, stopsPerDay: 3, today: '2026-11-09', base: BASE });
  const seen = new Map();
  let violations = 0, repeats = 0;
  for (const d of r.days) {
    for (const st of d.stops) {
      if (seen.has(st.id)) {
        repeats++;
        if (s.daysBetween(seen.get(st.id), d.date) < st.cadence_days) violations++;
      }
      seen.set(st.id, d.date);
    }
  }
  eq('nothing is revisited inside its cadence', violations, 0);
  yes('but sites do come round again over 8 weeks', repeats > 0, `${repeats} repeat visits`);

  // a site visited yesterday on a 14-day cadence cannot appear this week
  const recent = s.buildSchedule(sites({ 1: { last_visit_at: '2026-11-08' } }), {
    start: '2026-11-09', weeks: 1, stopsPerDay: 3, today: '2026-11-09', base: BASE,
  });
  const week1 = recent.days.flatMap((d) => d.stops.map((x) => x.id));
  yes('a site visited yesterday is held back', !week1.includes(1));

  const due = s.buildSchedule(sites({ 1: { last_visit_at: '2026-10-01' } }), {
    start: '2026-11-09', weeks: 1, stopsPerDay: 3, today: '2026-11-09', base: BASE,
  });
  yes('one long overdue is scheduled immediately',
    due.days[0].stops.some((x) => x.id === 1));
}

console.log('\n=== filters and limits ===');
{
  const z = s.buildSchedule(sites(), {
    start: '2026-11-09', weeks: 2, stopsPerDay: 3, zones: ['East'], today: '2026-11-09', base: BASE,
  });
  yes('a zone filter is obeyed', z.days.every((d) => !d.zone || d.zone === 'East'));
  yes('and days with nothing due are left empty, not filled from elsewhere',
    z.days.some((d) => d.stops.length === 0));

  const n = s.buildSchedule(sites(), { start: '2026-11-09', weeks: 1, stopsPerDay: 2, today: '2026-11-09', base: BASE });
  yes('stops per day is a ceiling', n.days.every((d) => d.stops.length <= 2));

  const big = s.buildSchedule(sites(), { start: '2026-11-09', weeks: 1, stopsPerDay: 99, today: '2026-11-09', base: BASE });
  yes('an absurd stops-per-day is clamped', big.days.every((d) => d.stops.length <= 20));

  const nowhere = s.buildSchedule([], { start: '2026-11-09', weeks: 1, today: '2026-11-09', base: BASE });
  eq('an empty site list gives empty days, not a crash', nowhere.summary.stops, 0);
  eq('and says so', nowhere.summary.empty_days, 5);

  const noCoords = s.buildSchedule(
    sites().map((x) => ({ ...x, lat: null, lng: null })),
    { start: '2026-11-09', weeks: 1, today: '2026-11-09', base: BASE }
  );
  eq('sites with no coordinates are left out', noCoords.summary.stops, 0);

  let threw = '';
  try { s.buildSchedule(sites(), { weeks: 1 }); } catch (e) { threw = e.message; }
  yes('a missing start date is refused', /start date/i.test(threw), threw);
}

console.log('\n=== the summary tells the truth ===');
{
  const r = s.buildSchedule(sites(), { start: '2026-11-09', weeks: 2, stopsPerDay: 3, today: '2026-11-09', base: BASE });
  const counted = r.days.reduce((t, d) => t + d.stops.length, 0);
  eq('the stop count matches the days', r.summary.stops, counted);
  eq('working days matches the day list', r.summary.working_days, r.days.length);
  const ids = new Set(r.days.flatMap((d) => d.stops.map((x) => x.id)));
  eq('sites touched matches', r.summary.sites_touched, ids.size);
  eq('first date is the start', r.summary.first_date, '2026-11-09');
  yes('unused plus touched covers the pool',
    r.unused.length + ids.size === r.summary.sites_available,
    `${r.unused.length} + ${ids.size} = ${r.summary.sites_available}`);
  // the caller's objects must come back unharmed
  const original = sites();
  s.buildSchedule(original, { start: '2026-11-09', weeks: 2, today: '2026-11-09', base: BASE });
  yes('the input sites are not mutated', original.every((x) => x.availableOn === undefined));
}

console.log('\n=== grouped into weeks for reading ===');
{
  const r = s.buildSchedule(sites(), { start: '2026-11-09', weeks: 3, stopsPerDay: 3, today: '2026-11-09', base: BASE });
  const weeks = s.byWeek(r.days);
  eq('three weeks come back as three groups', weeks.length, 3);
  eq('each week starts on a Monday', weeks.every((w) => s.dayOfWeek(w.week_of) === 'mon'), 'true');
  eq('weeks are in order', weeks.map((w) => w.week_of).join(' '),
    '2026-11-09 2026-11-16 2026-11-23');
  eq('no day is lost in the grouping',
    weeks.reduce((t, w) => t + w.days.length, 0), r.days.length);
  // a week that starts mid-week still groups under its Monday
  const mid = s.byWeek([{ date: '2026-11-12', stops: [] }]);
  eq('a Thursday groups under its Monday', mid[0].week_of, '2026-11-09');
}

console.log('\n=== highest value lands earliest ===');
{
  const r = s.buildSchedule(sites(), { start: '2026-11-09', weeks: 1, stopsPerDay: 3, today: '2026-11-09', base: BASE });
  const firstDayScores = r.days[0].stops.map((x) => x.score);
  const lastDayScores = r.days[r.days.length - 1].stops.map((x) => x.score);
  const avg = (a) => (a.length ? a.reduce((t, n) => t + n, 0) / a.length : 0);
  yes('the first day beats the last', avg(firstDayScores) > avg(lastDayScores),
    `${Math.round(avg(firstDayScores))} vs ${Math.round(avg(lastDayScores))}`);
}

console.log(`\n────────────────────────────────\npassed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
