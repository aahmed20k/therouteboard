// Everything that is already scheduled, on one grid.
//
//   GET /api/calendar?from=YYYY-MM-DD&to=YYYY-MM-DD
//
// A manager's week was spread across five screens: routes on Assign, booked
// visits inside the call log, callbacks only visible to the caller who agreed
// to them, call lists with a due date nobody saw after handing them out, and
// chase dates on Referrals. Each screen answers "what is on this list"; none
// of them answers "what is happening on Thursday", which is the question you
// ask before promising anybody anything.
//
// Six kinds of thing, all of them already in the database with a date on them:
//
//   route     a rep's day — a zone, some stops, who is driving it
//   booked    a practice expecting somebody at a time, from a booked call
//   callback  a practice that asked to be rung back on a day
//   calllist  a batch of practices given to a caller, due by a day
//   chase     a referral somebody said they would chase by a day
//   revisit   a rep said on the debrief they would be back by a day
//
// …and three a person puts there by hand, because a staff meeting, a
// conference or a day somebody is out had nowhere to live and stayed in
// somebody's head:
//
//   meeting   a meeting somebody arranged
//   event     anything else with a date on it
//   timeoff   somebody is not working that day
//
// Nothing here is new work for the user: every one of these already existed
// and was already being tracked. This is the one place they are all visible
// at once.
//
// One query per kind rather than a union, because they share no columns worth
// forcing together and six small indexed reads over a month of dates cost
// less than one clever join that nobody can change later.

const express = require('express');
const db = require('../db');
const auth = require('../auth');
const { businessTz, isDateString, timeIn } = require('../clock');
const { LABEL: REFERRAL_LABEL } = require('../referrals');

const router = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// A DATE column comes back from pg as a JavaScript Date at the server's local
// midnight, which in UTC is the day before in Ohio. Everything that leaves
// here is a plain YYYY-MM-DD string, so no screen has to know that.
const asDay = (v) => {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};

// How far either side of today the calendar will go in one request. A month
// view asks for about six weeks; this leaves room for a quarter without
// letting a crafted URL ask for ten years of rows.
const MAX_SPAN_DAYS = 120;

function range(req) {
  const { from, to } = req.query;
  if (!isDateString(from) || !isDateString(to)) {
    const e = new Error('from and to must be YYYY-MM-DD dates');
    e.status = 400;
    throw e;
  }
  if (to < from) {
    const e = new Error('to is before from');
    e.status = 400;
    throw e;
  }
  const days = Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
  if (days > MAX_SPAN_DAYS) {
    const e = new Error(`that is more than ${MAX_SPAN_DAYS} days`);
    e.status = 400;
    throw e;
  }
  return { from, to };
}

router.get('/calendar', auth.requirePermission('plan:read:all'), wrap(async (req, res) => {
  const { from, to } = range(req);
  const tz = businessTz();

  const [routes, meetings, callbacks, lists, chases, revisits, entries] = await Promise.all([
    // Routes. The counts come from the stops so a day that has been worked
    // reads as worked rather than as a plan — a calendar that cannot tell you
    // what already happened is a calendar you check twice.
    db.many(
      `SELECT p.id, p.plan_date, u.name AS who, u.id AS who_id, z.name AS zone,
              count(ps.id)::int AS stops,
              count(*) FILTER (WHERE ps.status = 'done')::int AS done,
              count(*) FILTER (WHERE ps.status = 'skipped')::int AS skipped
         FROM day_plans p
         JOIN users u ON u.id = p.user_id
         LEFT JOIN zones z ON z.id = p.zone_id
         LEFT JOIN plan_stops ps ON ps.plan_id = p.id
        WHERE p.plan_date BETWEEN $1::date AND $2::date
        GROUP BY p.id, p.plan_date, u.name, u.id, z.name
        ORDER BY p.plan_date, u.name`,
      [from, to]
    ),

    // Meetings: a practice that agreed to a time. The one kind here with a
    // clock on it, and the only kind where being wrong costs somebody a
    // wasted morning — so it carries whether a rep is actually routed there.
    db.many(
      `SELECT c.id, (c.appointment_at AT TIME ZONE $3)::date AS day,
              to_char(c.appointment_at AT TIME ZONE $3, 'HH24:MI') AS at,
              s.id AS site_id, s.name AS site, s.city, z.name AS zone,
              u.name AS booked_by, s.referral_contact AS ask_for,
              EXISTS (
                SELECT 1 FROM plan_stops ps
                  JOIN day_plans p ON p.id = ps.plan_id
                 WHERE ps.site_id = s.id
                   AND p.plan_date = (c.appointment_at AT TIME ZONE $3)::date
              ) AS routed
         FROM calls c
         JOIN sites s ON s.id = c.site_id
         LEFT JOIN zones z ON z.id = s.zone_id
         LEFT JOIN users u ON u.id = c.user_id
        WHERE c.appointment_at IS NOT NULL
          AND (c.appointment_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
        ORDER BY c.appointment_at`,
      [from, to, tz]
    ),

    // Callbacks. Only the latest call per practice counts: a practice rung
    // three times has three callback dates on it and two of them are history.
    db.many(
      `SELECT DISTINCT ON (c.site_id)
              c.id, c.callback_on AS day, c.callback_at, s.id AS site_id, s.name AS site, s.city,
              u.name AS who, u.id AS who_id, c.note
         FROM calls c
         JOIN sites s ON s.id = c.site_id
         LEFT JOIN users u ON u.id = c.user_id
        WHERE c.callback_on BETWEEN $1::date AND $2::date
        ORDER BY c.site_id, c.called_at DESC`,
      [from, to]
    ),

    // Call lists: one row per caller per due date, not one per practice. A
    // batch of forty handed to one person is one thing on a Tuesday, and
    // forty chips would bury every other kind on the grid.
    db.many(
      `SELECT s.assign_due AS day, u.name AS who, u.id AS who_id,
              count(*)::int AS n,
              count(*) FILTER (WHERE s.lead = 'lead')::int AS leads
         FROM sites s
         JOIN users u ON u.id = s.assigned_to
        WHERE s.active AND s.assign_due BETWEEN $1::date AND $2::date
        GROUP BY s.assign_due, u.name, u.id
        ORDER BY s.assign_due, u.name`,
      [from, to]
    ),

    // Referrals waiting on somebody, with the date they said they would chase
    // it by. Only ones still open — a referral that has landed needs no chase.
    db.many(
      `SELECT r.id, r.chase_by AS day, s.id AS site_id, s.name AS site,
              r.therapy, r.status, u.name AS who
         FROM referrals r
         JOIN sites s ON s.id = r.site_id
         LEFT JOIN users u ON u.id = r.logged_by
        WHERE r.chase_by BETWEEN $1::date AND $2::date
          AND r.status NOT IN ('received', 'lost')
        ORDER BY r.chase_by, s.name`,
      [from, to]
    ),

    // "I'll be back by —", written on the debrief by the rep who said it.
    // Latest per practice for the same reason callbacks are.
    db.many(
      `SELECT DISTINCT ON (v.site_id)
              v.id, v.next_visit_due AS day, s.id AS site_id, s.name AS site,
              s.city, u.name AS who, u.id AS who_id
         FROM visits v
         JOIN sites s ON s.id = v.site_id
         LEFT JOIN users u ON u.id = v.user_id
        WHERE v.next_visit_due BETWEEN $1::date AND $2::date
          AND v.status = 'complete'
        ORDER BY v.site_id, v.checked_in_at DESC`,
      [from, to]
    ),

    // The ones somebody typed.
    db.many(
      `SELECT e.id, e.kind, e.title, e.day, e.note,
              to_char(e.start_time, 'HH24:MI') AS at,
              to_char(e.end_time, 'HH24:MI') AS until,
              e.site_id, s.name AS site, e.for_user_id, u.name AS for_name
         FROM calendar_entries e
         LEFT JOIN sites s ON s.id = e.site_id
         LEFT JOIN users u ON u.id = e.for_user_id
        WHERE e.day BETWEEN $1::date AND $2::date
        ORDER BY e.day, e.start_time NULLS LAST, e.title`,
      [from, to]
    ),
  ]);

  // One shape for the screen, so the grid draws a chip without knowing which
  // of six tables it came from. `href` is where that chip takes you: the
  // calendar says what is happening and then gets out of the way.
  const events = [];

  for (const r of routes) {
    const left = r.stops - r.done - r.skipped;
    events.push({
      kind: 'route',
      day: asDay(r.plan_date),
      at: null,
      title: r.who,
      sub: [r.zone || 'no zone', `${r.stops} ${r.stops === 1 ? 'stop' : 'stops'}`,
        r.done ? `${r.done} done` : null].filter(Boolean).join(' · '),
      who: r.who,
      who_id: r.who_id,
      done: r.stops > 0 && left === 0,
      href: `/assign?route=${asDay(r.plan_date)}&rep=${r.who_id}`,
    });
  }

  for (const m of meetings) {
    events.push({
      kind: 'booked',
      day: asDay(m.day),
      at: m.at,
      title: m.site,
      sub: [m.ask_for ? `ask for ${m.ask_for}` : null, m.city || m.zone,
        m.routed ? null : 'nobody is routed there'].filter(Boolean).join(' · '),
      who: m.booked_by,
      who_id: null,
      warn: !m.routed,
      href: `/sites?open=${m.site_id}`,
    });
  }

  for (const c of callbacks) {
    events.push({
      kind: 'callback',
      day: asDay(c.day),
      // A call back can carry an hour now — "after lunch" is half past one,
      // not Tuesday — and the grid already knows how to place one. Rows from
      // before call backs had hours stay all-day, as they were.
      at: c.callback_at ? timeIn(c.callback_at) : null,
      title: c.site,
      sub: [c.who ? `${c.who} to call` : 'to call', c.city].filter(Boolean).join(' · '),
      who: c.who,
      who_id: c.who_id,
      href: `/sites?open=${c.site_id}`,
    });
  }

  for (const l of lists) {
    events.push({
      kind: 'calllist',
      day: asDay(l.day),
      at: null,
      title: `${l.who} · ${l.n} to call`,
      // The row already says "Call list" and the title already says how many,
      // so there is only something to add when some of them are already warm.
      sub: l.leads ? `${l.leads} already worth a visit` : '',
      who: l.who,
      who_id: l.who_id,
      href: '/calls',
    });
  }

  for (const c of chases) {
    events.push({
      kind: 'chase',
      day: asDay(c.day),
      at: null,
      title: c.site,
      // The status in the words the Referrals screen uses, not the column
      // value. "missing_info" is a database row, not a sentence. The therapy
      // travels on its own so the screen can spell out whatever shorthand
      // whoever logged it typed.
      therapy: c.therapy || null,
      sub: REFERRAL_LABEL[c.status] || c.status,
      who: c.who,
      who_id: null,
      href: '/review',
    });
  }

  for (const v of revisits) {
    events.push({
      kind: 'revisit',
      day: asDay(v.day),
      at: null,
      title: v.site,
      sub: [v.who ? `${v.who} said they would return` : 'return due',
        v.city].filter(Boolean).join(' · '),
      who: v.who,
      who_id: v.who_id,
      href: `/sites?open=${v.site_id}`,
    });
  }

  for (const e of entries) {
    events.push({
      kind: e.kind,
      day: asDay(e.day),
      at: e.at,
      until: e.until,
      title: e.title,
      sub: [e.site || null, e.for_name || null, e.note || null]
        .filter(Boolean).join(' · '),
      who: e.for_name,
      who_id: e.for_user_id,
      site_id: e.site_id,
      note: e.note,
      // The only kind the calendar owns, so the only kind it can open for
      // editing rather than hand off to the screen that owns it.
      entry_id: e.id,
      href: null,
    });
  }

  // Timed things first within a day, then by kind, then by name — the same
  // order a person reads a day in: what has a clock on it, then the rest.
  const ORDER = {
    booked: 0, meeting: 1, event: 2, route: 3,
    calllist: 4, callback: 5, revisit: 6, chase: 7, timeoff: 8,
  };
  events.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1
    : (a.at || '99:99').localeCompare(b.at || '99:99'))
    || ORDER[a.kind] - ORDER[b.kind]
    || String(a.title).localeCompare(String(b.title)));

  res.json({ from, to, events });
}));

// Who an entry can be for. The user list itself needs users:manage, which a
// manager has and an owner does not — and this is a dropdown of names, not an
// account list, so it asks for the permission the calendar already has.
router.get('/calendar/people', auth.requirePermission('plan:read:all'), wrap(async (req, res) => {
  const people = await db.many(
    `SELECT id, name, role FROM users WHERE active ORDER BY name`);
  res.json({ people });
}));

// ----------------------------------------------------------- the entries ----
//
// Writing is a manager's job, the same permission that builds a route. An
// owner reads this calendar and does not fill it, which is the shape every
// other screen already has.

const KINDS = new Set(['meeting', 'event', 'timeoff']);
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// What came in, checked, with every empty string turned into a real null so
// the database holds one kind of nothing rather than two.
function entryFrom(body) {
  const kind = String(body.kind || 'event');
  if (!KINDS.has(kind)) {
    const e = new Error('that is not a kind of entry'); e.status = 400; throw e;
  }
  const title = String(body.title || '').trim();
  if (!title) {
    const e = new Error('give it a title'); e.status = 400; throw e;
  }
  if (title.length > 200) {
    const e = new Error('that title is too long'); e.status = 400; throw e;
  }
  const day = String(body.day || '');
  if (!isDateString(day)) {
    const e = new Error('give it a date'); e.status = 400; throw e;
  }
  const time = (v) => {
    const t = String(v || '').trim();
    if (!t) return null;
    if (!TIME.test(t)) {
      const e = new Error('a time looks like 14:30'); e.status = 400; throw e;
    }
    return t;
  };
  const start = time(body.start_time);
  const end = time(body.end_time);
  if (start && end && end < start) {
    const e = new Error('it cannot end before it starts'); e.status = 400; throw e;
  }
  // An end time with no start is a time nobody can read. It is dropped rather
  // than refused, because the entry is still worth having.
  const num = (v) => (v === 0 || v ? Number(v) : null);
  const site = Number.isInteger(num(body.site_id)) ? num(body.site_id) : null;
  const who = Number.isInteger(num(body.for_user_id)) ? num(body.for_user_id) : null;
  const note = String(body.note || '').trim().slice(0, 2000) || null;
  return { kind, title, day, start, end: start ? end : null, site, who, note };
}

router.post('/calendar/entries', auth.requirePermission('plan:write'), wrap(async (req, res) => {
  const e = entryFrom(req.body || {});
  const row = await db.one(
    `INSERT INTO calendar_entries
       (kind, title, day, start_time, end_time, site_id, for_user_id, note, created_by)
     VALUES ($1,$2,$3::date,$4::time,$5::time,$6,$7,$8,$9)
     RETURNING id`,
    [e.kind, e.title, e.day, e.start, e.end, e.site, e.who, e.note, req.session.user.id]
  );
  res.status(201).json({ id: row.id });
}));

router.patch('/calendar/entries/:id', auth.requirePermission('plan:write'), wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'bad id' });
  const e = entryFrom(req.body || {});
  const row = await db.one(
    `UPDATE calendar_entries
        SET kind = $2, title = $3, day = $4::date, start_time = $5::time,
            end_time = $6::time, site_id = $7, for_user_id = $8, note = $9,
            updated_at = now()
      WHERE id = $1
      RETURNING id`,
    [id, e.kind, e.title, e.day, e.start, e.end, e.site, e.who, e.note]
  );
  if (!row) return res.status(404).json({ error: 'that entry is gone' });
  return res.json({ id: row.id });
}));

router.delete('/calendar/entries/:id', auth.requirePermission('plan:write'), wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'bad id' });
  const row = await db.one('DELETE FROM calendar_entries WHERE id = $1 RETURNING id', [id]);
  if (!row) return res.status(404).json({ error: 'that entry is gone' });
  return res.json({ ok: true });
}));

module.exports = router;
