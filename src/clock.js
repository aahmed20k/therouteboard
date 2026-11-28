// One definition of "today".
//
// This exists because of a real bug. Day plans were written with the UTC date
// (`new Date().toISOString().slice(0,10)`) but looked up with Postgres's
// `current_date`, which is the database server's local date. Those two disagree
// for several hours every evening, so a rep working after 7pm Eastern had their
// trail silently stop recording and their visits never linked to the day's plan.
//
// A pharmacy's day is its own local day — not UTC, and not whatever timezone the
// database host happens to be set to. So "today" is computed here, in the
// business timezone, and always passed to SQL as a parameter. Nothing that means
// "the business day" should use `current_date`.
//
// Rolling windows like `current_date - 90` are fine: they are approximate
// ranges, not an exact day, and being a few hours off does not change anything.

const zone = require('./zone');

const DEFAULT_TZ = zone.DEFAULT_ZONE;

// The account's zone if a manager has set one, else BUSINESS_TZ. See zone.js.
function businessTz() {
  return zone.get();
}

// en-CA formats as YYYY-MM-DD, which is what a DATE column wants.
function todayIn(tz = businessTz()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
  } catch (e) {
    // an unknown timezone should not take the app down
    console.error(`Unknown time zone "${tz}", falling back to ${DEFAULT_TZ}`);
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: DEFAULT_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
  }
}

const isDateString = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

/**
 * How far ahead of UTC the business timezone was at a given instant, in ms.
 *
 * Worked out by reading the wall clock in that zone and treating the reading
 * as if it were UTC: the difference between the two is the offset. Done this
 * way rather than with a table because the offset changes twice a year and a
 * hard-coded -5 is wrong for seven months of it.
 */
function offsetMsAt(t, tz = businessTz()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(t));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  // Some engines render midnight as hour 24 rather than 00.
  const hour = p.hour === '24' ? '00' : p.hour;
  const asIfUtc = Date.parse(`${p.year}-${p.month}-${p.day}T${hour}:${p.minute}:${p.second}Z`);
  return asIfUtc - t;
}

/**
 * The instant at which a given wall-clock time falls on a given business day.
 *
 *   atBusinessTime('2026-11-09', '13:30') → '2026-11-09T18:30:00.000Z'
 *
 * Takes the day and the time rather than reading a clock, so it stays
 * testable and so callqueue can use the result without owning a clock.
 *
 * Why the loop: the first guess assumes the day's offset is whatever it is at
 * the same wall time in UTC, which is wrong on the two days a year the clocks
 * change. Applying the offset and recomputing it lands on the right instant.
 * Twice is enough — the second pass only moves on a real transition.
 *
 * @param day  YYYY-MM-DD, a business day
 * @param hhmm 24-hour wall time, "13:30"
 * @returns an ISO timestamp, or null if either argument is unusable
 */
function atBusinessTime(day, hhmm, tz = businessTz()) {
  if (!isDateString(day)) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  const naive = Date.parse(
    `${day}T${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}:00Z`);
  if (!Number.isFinite(naive)) return null;
  let t = naive;
  for (let i = 0; i < 2; i += 1) t = naive - offsetMsAt(t, tz);
  return new Date(t).toISOString();
}

/** The wall-clock time in the business timezone, as "HH:MM". */
function timeIn(t = Date.now(), tz = businessTz()) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hour12: false, hour: '2-digit', minute: '2-digit',
  }).format(new Date(t));
}

module.exports = {
  todayIn, businessTz, isDateString, DEFAULT_TZ,
  atBusinessTime, timeIn, offsetMsAt,
};
