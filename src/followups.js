// Follow-ups: everything somebody owes somebody else, on one list.
//
// The app creates work in five places and showed it in five places. A caller
// promises to ring back on Thursday and that promise lives in the call log; a
// practice books a visit and that lives in appointments; a rep writes "come
// back in a fortnight" and that lives on the visit; intake chases a referral
// and that lives on the referral. Each is a real commitment and none of them
// had a screen that asked, in one go, what is outstanding and who is doing it.
//
// Two rules hold this together.
//
// Nothing is stored twice. Every item is derived, each time, from the rows
// that already exist — so a call-back leaves this list the moment the call is
// logged, and there is no second place to tick anything off, no "mark done"
// that can disagree with what actually happened. The only thing written down
// is who owns an item, because that is the one fact no other table knows.
//
// Nothing appears twice. The Stuck list (stuck.js) covers the same ground once
// a commitment has gone past its date, so an item that both sources can
// produce is taken from whichever one knows more about it, keyed on item_key.
// Folding Stuck in here rather than leaving it on the dashboard is the point:
// a practice that stopped moving is a follow-up, not a separate genre of
// problem.
//
// Who an item naturally belongs to is a property of the item, not of the
// person looking: a call-back is a caller's job whether or not a manager has
// put a name to it. `role` carries that, so an unassigned list can still be
// read as "the phones owe four of these".
//
// No patient details, here or anywhere: an item names the practice and the
// therapy line, never a person.

const db = require('./db');
const { words: W } = require('./terms');
const { todayIn } = require('./clock');
const stuck = require('./stuck');
const appointments = require('./appointments');

// How far ahead a commitment counts as something to be getting on with. Two
// weeks is the horizon the Assign screen already plans over, so an item that
// appears here is one a manager can actually put on somebody's week.
const HORIZON_DAYS = 14;

// What each kind of item is, who does it, and how it sorts. `rank` is the
// order the list reads in when nothing is overdue: promises made to a practice
// first, then work the practice is waiting on, then our own housekeeping.
const KINDS = {
  callback:    { role: 'caller', rank: 1, label: 'Call back' },
  appointment: { role: 'rep',    rank: 2, label: 'Booked visit' },
  revisit:     { role: 'rep',    rank: 3, label: 'Revisit due' },
  referral:    { role: 'intake', rank: 4, get label() { return `${W().Referral}`; } },
  // A manager's job, not a caller's: fixing an address needs sites:write.
  address:     { role: 'manager', rank: 5, label: 'Address to fix' },
  email:       { role: 'rep',    rank: 6, label: 'Introduction' },
  stuck:       { role: null,     rank: 7, label: 'Stopped moving' },
  // A lead a manager handed to somebody by name, rather than put on a route.
  // Ranked first: it is the only item on this list that a person was asked
  // for directly, and the one they will be asked about.
  task:        { role: null,     rank: 0, label: 'Asked of you' },
};

/** pg hands a DATE back as a JS Date; slicing String(date) gives nonsense. */
function asDay(v) {
  if (!v) return null;
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  }
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

const DAY_MS = 86400000;
function daysBetween(from, to) {
  const a = asDay(from);
  const b = asDay(to);
  if (!a || !b) return null;
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / DAY_MS);
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * Everything outstanding, newest commitment first, with its owner attached.
 *
 * @param opts.today     business date to reckon against, for tests
 * @param opts.userId    only items assigned to this person
 * @param opts.horizon   days ahead to look
 */
async function list(opts = {}) {
  const today = opts.today || todayIn();
  const horizon = Number.isFinite(opts.horizon) ? Number(opts.horizon) : HORIZON_DAYS;
  const until = asDay(new Date(Date.parse(`${today}T12:00:00Z`) + horizon * DAY_MS));
  const items = [];
  const seen = new Set();

  const add = (item) => {
    if (seen.has(item.item_key)) return;
    seen.add(item.item_key);
    items.push(item);
  };

  // --- handed to somebody by name -------------------------------------------
  //
  // A practice worth a visit that does not fit any route being built — an
  // hour outside the zone, or needing a call rather than a visit — can be
  // given to a person instead. It arrives here rather than in a task list of
  // its own, because "what has been handed to me" is a question this list
  // already answers on every screen, and a second list answering the same
  // question in a different place is how things get missed.
  //
  // Open actions only: one that has been marked done, or replaced by another
  // decision about the same practice, is over.
  const handed = await db.many(
    `SELECT la.id, la.site_id, la.action, la.assigned_to, la.due_on, la.reason,
            la.created_at, s.name, s.city, u.name AS by_name
       FROM lead_actions la
       JOIN sites s ON s.id = la.site_id
       LEFT JOIN users u ON u.id = la.created_by
      WHERE la.closed_at IS NULL
        AND la.action IN ('assigned', 'intake')
        AND s.active`,
  );
  for (const t of handed) {
    const due = asDay(t.due_on);
    const late = due ? daysBetween(due, today) : null;
    if (due && due > until) continue;
    add({
      item_key: `task:${t.id}`,
      kind: 'task',
      site_id: t.site_id,
      ref_id: t.id,
      name: t.name,
      city: t.city || '',
      due_on: due,
      overdue_days: late > 0 ? late : 0,
      role: t.action === 'intake' ? 'intake' : null,
      why: t.reason
        ? `${t.reason}${t.by_name ? ` — ${t.by_name}` : ''}`
        : (t.action === 'intake'
          ? 'Sent to intake: they have a patient for us'
          : `Handed to you${t.by_name ? ` by ${t.by_name}` : ''}`),
      link: `/sites?site=${t.site_id}`,
      suggested_user_id: t.assigned_to || null,
      // The person it was given to owns it outright: this is not a
      // suggestion derived from who did the work, it is an instruction.
      handed_to: t.assigned_to || null,
      can_finish: true,
    });
  }

  // --- call-backs we promised -----------------------------------------------
  //
  // The latest call at each practice, where that call ended in a promise to
  // ring back and nothing has been logged since. A newer call of any kind
  // means somebody already went back, so the promise is kept and gone.
  const callbacks = await db.many(
    `SELECT DISTINCT ON (c.site_id)
            c.id, c.site_id, c.callback_on, c.callback_at, c.user_id, c.next_action,
            s.name, s.city
       FROM calls c
       JOIN sites s ON s.id = c.site_id
      WHERE s.active AND NOT s.do_not_call
      ORDER BY c.site_id, c.called_at DESC`,
  );
  for (const c of callbacks) {
    const due = asDay(c.callback_on);
    if (!due || due > until) continue;
    const late = daysBetween(due, today);
    add({
      item_key: `callback:${c.site_id}`,
      kind: 'callback',
      site_id: c.site_id,
      ref_id: null,
      name: c.name,
      city: c.city || '',
      due_on: due,
      overdue_days: late > 0 ? late : 0,
      role: KINDS.callback.role,
      why: late > 0
        ? `We said we would ring back ${plural(late, 'day', 'days')} ago`
        : (late === 0 ? 'We said we would ring back today'
          : `We said we would ring back in ${plural(-late, 'day', 'days')}`)
        + (c.next_action ? ` — ${c.next_action}` : ''),
      link: `/calls?site=${c.site_id}`,
      suggested_user_id: c.user_id || null,
    });
  }

  // --- visits a practice has booked and nobody has routed -------------------
  const booked = await appointments.unrouted(today, horizon);
  for (const a of booked) {
    const late = daysBetween(a.date, today);
    add({
      item_key: `appointment:${a.site_id}`,
      kind: 'appointment',
      site_id: a.site_id,
      ref_id: null,
      name: a.name,
      city: '',
      due_on: asDay(a.date),
      overdue_days: late > 0 ? late : 0,
      role: KINDS.appointment.role,
      why: `Booked for ${a.date}${a.time ? ` at ${a.time}` : ''} and not on anybody's route`,
      link: `/assign?view=routes&site=${a.site_id}`,
      suggested_user_id: null,
    });
  }

  // --- a revisit date a rep set at the door ---------------------------------
  //
  // The latest visit at each practice, where the rep named a date to come back
  // and nobody has been since.
  const revisits = await db.many(
    `SELECT DISTINCT ON (v.site_id)
            v.site_id, v.next_visit_due, v.next_action, v.user_id,
            s.name, s.city
       FROM visits v
       JOIN sites s ON s.id = v.site_id
      WHERE s.active AND NOT s.do_not_call AND s.visit_policy <> 'no_reps'
        AND v.checked_in_at IS NOT NULL
      ORDER BY v.site_id, v.checked_in_at DESC`,
  );
  for (const v of revisits) {
    const due = asDay(v.next_visit_due);
    if (!due || due > until) continue;
    const late = daysBetween(due, today);
    add({
      item_key: `revisit:${v.site_id}`,
      kind: 'revisit',
      site_id: v.site_id,
      ref_id: null,
      name: v.name,
      city: v.city || '',
      due_on: due,
      overdue_days: late > 0 ? late : 0,
      role: KINDS.revisit.role,
      why: (late > 0
        ? `A revisit was due ${plural(late, 'day', 'days')} ago`
        : `A revisit is due ${late === 0 ? 'today' : `in ${plural(-late, 'day', 'days')}`}`)
        + (v.next_action ? ` — ${v.next_action}` : ''),
      link: `/sites?site=${v.site_id}`,
      suggested_user_id: v.user_id || null,
    });
  }

  // --- an address a practice has told us is wrong ---------------------------
  //
  // Urgent in a quiet way: until somebody with sites:write corrects it, the
  // practice is off every route, so the longer it sits here the longer a real
  // practice goes unvisited for a clerical reason.
  const addresses = await db.many(
    `SELECT s.id, s.name, s.city, s.addr, s.addr_suspect_at, s.addr_suspect_note,
            (CURRENT_DATE - s.addr_suspect_at::date) AS days
       FROM sites s
      WHERE s.active AND s.addr_suspect_at IS NOT NULL
      ORDER BY s.addr_suspect_at`,
  );
  for (const s of addresses) {
    add({
      item_key: `address:${s.id}`,
      kind: 'address',
      site_id: s.id,
      ref_id: null,
      name: s.name,
      city: s.city || '',
      due_on: null,
      overdue_days: Number(s.days) > 0 ? Number(s.days) : 0,
      role: KINDS.address.role,
      why: 'They told us on the phone this is not their address, so they are off '
        + `every route until it is fixed${s.addr_suspect_note ? ` — ${s.addr_suspect_note}` : ''}`,
      link: `/sites?site=${s.id}&edit=addr`,
      suggested_user_id: null,
    });
  }

  // --- an introduction nobody has sent --------------------------------------
  //
  // Only where somebody has actually put an email address on the practice.
  // Without one this would be a list of every practice we have not written to,
  // which is not a follow-up, it is the whole territory.
  const emails = await db.many(
    `SELECT DISTINCT ON (s.id) s.id, s.name, s.city
       FROM sites s
       JOIN site_contacts sc ON sc.site_id = s.id
      WHERE s.active AND NOT s.do_not_call
        AND s.intro_emailed_at IS NULL
        AND sc.email IS NOT NULL AND sc.email <> ''
      ORDER BY s.id`,
  );
  for (const s of emails) {
    add({
      item_key: `email:${s.id}`,
      kind: 'email',
      site_id: s.id,
      ref_id: null,
      name: s.name,
      city: s.city || '',
      due_on: null,
      overdue_days: 0,
      role: KINDS.email.role,
      why: 'We have an email address and have never written to them',
      link: `/email?site=${s.id}`,
      suggested_user_id: null,
    });
  }

  // --- and everything that has already stopped moving -----------------------
  //
  // Taken last, so anything above — which knows the date and the promise —
  // wins over the Stuck list's view of the same practice.
  const stopped = await stuck.list({ today });
  // The Stuck list reads some of the same rows this does — the unrouted
  // appointments come from the identical query, and a promised call back is
  // the same promise. Keyed only on "stuck:<site>" those arrived as a second
  // row saying the same thing in different words, which is exactly the
  // duplication the header above promises not to produce. So a stuck row
  // about a practice this list already has a dated commitment for is dropped:
  // the row already there knows the date and what was promised, and this one
  // does not.
  const committed = new Set(
    items.filter((i) => ['callback', 'appointment', 'revisit'].includes(i.kind))
      .map((i) => i.site_id),
  );
  for (const it of stopped.items) {
    // A stuck row carries its practice in site_id or, for some kinds, ref_id.
    const site = it.site_id
      || (['site', 'appointment', 'visit', 'plan'].includes(it.kind) ? it.ref_id : null);
    if (it.kind !== 'referral' && site && committed.has(site)) continue;
    const key = it.kind === 'referral'
      ? `referral:${it.ref_id}`
      : `stuck:${site || it.name}`;
    const kind = it.kind === 'referral' ? 'referral' : 'stuck';
    add({
      item_key: key,
      kind,
      site_id: site || null,
      ref_id: it.ref_id || null,
      name: it.name,
      city: it.city || '',
      due_on: asDay(it.due_on) || null,
      overdue_days: Number(it.days) > 0 ? Number(it.days) : 0,
      role: it.owner === 'intake' ? 'intake' : (KINDS[kind] || {}).role || null,
      why: it.why,
      link: it.link,
      suggested_user_id: it.owner_id || null,
      // Carried through so the Stuck rows keep the button that takes a
      // practice off somebody's list.
      can_unassign: it.can_unassign === true,
      owner_id: it.owner_id || null,
    });
  }

  // --- who owns what --------------------------------------------------------
  const owners = await db.many(
    `SELECT f.item_key, f.user_id, f.note, f.due_on, f.assigned_at,
            u.name AS user_name, u.role AS user_role
       FROM followup_owners f
       LEFT JOIN users u ON u.id = f.user_id`,
  );
  const byKey = new Map(owners.map((o) => [o.item_key, o]));
  for (const it of items) {
    const o = byKey.get(it.item_key);
    // A handed task carries its own owner: it was given to this person by
    // name, which is a stronger claim than the generic assignment table and
    // is what makes it land on their screen rather than the manager's.
    it.assigned_to = o ? o.user_id : (it.handed_to != null ? it.handed_to : null);
    it.assigned_to_name = o ? o.user_name : null;
    it.assigned_role = o ? o.user_role : null;
    it.assign_note = o ? o.note : null;
    it.assigned_at = o ? o.assigned_at : null;
    // A due date a manager set by hand beats the one the item came with.
    if (o && o.due_on) {
      it.due_on = asDay(o.due_on);
      const late = daysBetween(it.due_on, today);
      it.overdue_days = late > 0 ? late : 0;
    }
  }

  let out = items;
  const assignedCount = items.filter((it) => it.assigned_to != null).length;
  if (opts.userId != null) {
    const want = Number(opts.userId);
    out = items.filter((it) => it.assigned_to === want);
  } else if (!opts.includeAssigned) {
    // Given to somebody, so it is no longer a decision waiting to be made.
    //
    // This list answers "what needs me". An item a manager has handed to
    // a rep still needs doing, but it does not need the manager, and leaving
    // it here means the list never shrinks no matter how much gets dealt
    // with — which is how a follow-up list stops being read. It is not lost:
    // it is on the owner's own list, and the count of them is returned so
    // the manager can ask for them back.
    //
    // Only a deliberate assignment counts. Most rows here already show a
    // name on the right — the person whose work produced the item — and
    // that is a suggestion, not a decision anybody took.
    out = items.filter((it) => it.assigned_to == null);
  }

  // Overdue first, longest overdue at the top; then by the kind's own order,
  // then by when it is due. A list that opens on what is late is the only
  // ordering a manager reads twice.
  // Something a person was asked for by name comes first, overdue or not.
  // Everything else on this list is derived — a date that has passed, a
  // thing that stopped moving — and a reminder the system worked out should
  // not push an instruction from a manager off the bottom of a strip that
  // only shows six.
  const asked = (x) => (x.kind === 'task' ? 0 : 1);
  out.sort((a, b) => (asked(a) - asked(b))
    || (b.overdue_days - a.overdue_days)
    || ((KINDS[a.kind] || {}).rank || 9) - ((KINDS[b.kind] || {}).rank || 9)
    || String(a.due_on || '9999').localeCompare(String(b.due_on || '9999'))
    || String(a.name || '').localeCompare(String(b.name || '')));

  const byKind = {};
  for (const it of out) byKind[it.kind] = (byKind[it.kind] || 0) + 1;

  return {
    total: out.length,
    overdue: out.filter((it) => it.overdue_days > 0).length,
    unassigned: out.filter((it) => it.assigned_to == null).length,
    assigned: assignedCount,
    showing_assigned: !!opts.includeAssigned,
    by_kind: byKind,
    kinds: KINDS,
    today,
    items: out,
  };
}

/**
 * Put a name against an item, or take it off somebody.
 *
 * @param itemKey  as the list hands it out — 'callback:142'
 * @param userId   null to leave it unassigned
 */
async function assign(itemKey, { userId, by, note = null, due = null }) {
  const key = String(itemKey || '');
  const m = /^([a-z]+):(\d+)?/.exec(key);
  if (!m) {
    throw Object.assign(new Error('That is not a follow-up.'), { status: 400 });
  }
  const kind = m[1];
  const id = m[2] ? Number(m[2]) : null;
  // Referral items key on the referral; everything else keys on the practice.
  const siteId = kind === 'referral' ? null : id;
  const refId = kind === 'referral' ? id : null;

  await db.query(
    `INSERT INTO followup_owners (item_key, kind, site_id, ref_id, user_id,
                                  assigned_by, assigned_at, note, due_on)
     VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8)
     ON CONFLICT (item_key) DO UPDATE
        SET user_id = EXCLUDED.user_id, assigned_by = EXCLUDED.assigned_by,
            assigned_at = now(), note = EXCLUDED.note, due_on = EXCLUDED.due_on,
            kind = EXCLUDED.kind, site_id = EXCLUDED.site_id, ref_id = EXCLUDED.ref_id`,
    [key, kind, siteId, refId, userId == null ? null : Number(userId), by || null, note, due],
  );
  return { item_key: key, user_id: userId == null ? null : Number(userId) };
}

/** Just the count, for the badge on a person's Queue tab. */
async function countFor(userId, opts = {}) {
  const r = await list({ ...opts, userId });
  return { total: r.total, overdue: r.overdue };
}

module.exports = { list, assign, countFor, KINDS, HORIZON_DAYS };
