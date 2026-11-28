// The caller: phone work that happens before anyone drives anywhere.
//
//   GET    /api/calls/queue          who to call next, and what to ask
//   POST   /api/calls                log a call, and whatever it established
//   GET    /api/calls/recent         the last few days of calls, for a manager
//   GET    /api/calls/stats          today's counts, for the caller's own header
//   GET    /api/calls/appointments   visits booked but not yet on a route
//   GET    /api/sites/:id/calls      call history for one practice
//   PATCH  /api/sites/:id/intel      correct what a practice is called, etc.
//
// Logging a call and recording what it established is one request and one
// transaction. Two steps would mean a caller who gets interrupted mid-form
// leaves a call with no intel, or intel nobody can date.

const express = require('express');
const { words: W } = require('../terms');
const zone = require('../zone');
const db = require('../db');
const auth = require('../auth');
const events = require('../events');
const { guardIds } = require('../params');
const { listSites, scoringConfig } = require('../siteQuery');
const scoring = require('../scoring');
const cq = require('../callqueue');
const discovery = require('../discovery');
const declined = require('../declined');
const nophi = require('../nophi');
const appts = require('../appointments');
const stagestore = require('../stagestore');
const dayBefore = require('../daybefore');
const notify = require('../notify');
const { todayIn, businessTz, isDateString, atBusinessTime } = require('../clock');

const router = express.Router();
guardIds(router);
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const { requireAuth, requirePermission } = auth;

const DAY_CODES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const POLICIES = Object.keys(cq.VISIT_POLICY);

const text = (v, max) => {
  if (v === null) return null;
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  return s.slice(0, max);
};

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

// ---------------------------------------------------------------- intel ----

// Deliberately narrow. These are the things a phone call settles; tier,
// cadence and coordinates stay with the manager.
function readIntel(body) {
  const b = body || {};
  const out = {};
  if ('name' in b) {
    const n = text(b.name, 120);
    if (!n) throw bad(`${W().A_office} needs a name.`);
    out.name = n;
  }
  if ('name_verified' in b) out.name_verified = !!b.name_verified;
  if ('phone' in b) out.phone = text(b.phone, 40);
  if ('best_window' in b) out.best_window = text(b.best_window, 80);
  if ('referral_contact' in b) out.referral_contact = text(b.referral_contact, 80);
  if ('referral_contact_role' in b) out.referral_contact_role = text(b.referral_contact_role, 60);
  if ('intel_note' in b) out.intel_note = text(b.intel_note, 500);
  if ('do_not_call' in b) out.do_not_call = !!b.do_not_call;
  if ('visit_policy' in b) {
    const p = String(b.visit_policy || '').trim().toLowerCase();
    if (!POLICIES.includes(p)) throw bad(`Visit policy must be one of: ${POLICIES.join(', ')}`);
    out.visit_policy = p;
  }
  if ('provider_days' in b) {
    const raw = Array.isArray(b.provider_days) ? b.provider_days : [];
    const days = [...new Set(raw.map((d) => String(d).slice(0, 3).toLowerCase()))]
      .filter((d) => DAY_CODES.includes(d));
    out.provider_days = JSON.stringify(DAY_CODES.filter((d) => days.includes(d)));
  }
  return out;
}

// A fact is only worth a date if a human confirmed it. A voicemail establishes
// nothing, so it must not refresh the "confirmed on" stamp.
const CONFIRMS = new Set(['reached', 'gatekeeper']);

// Parameters are numbered as they are added rather than from a fixed offset.
// The first version always passed the user id whether or not the statement
// referred to it, and Postgres rejects an unused parameter it cannot type —
// so every call that did not confirm anything died with a 500.
async function applyIntel(client, siteId, intel, userId, confirmed, opts = {}) {
  const keys = Object.keys(intel);
  // Speaking to a human is itself the confirmation, whether or not they said
  // anything worth typing into the form.
  //
  // This used to return here on an empty intel object, and that one line was
  // the most expensive bug in the app. A caller rings, somebody picks up, and
  // they log it without filling anything in — because they learned nothing
  // new, or because the form had no field for what they did learn. Nothing
  // then marked the practice as confirmed. So: the manager's "confirmed"
  // count never moved however many calls were made, and the practice came
  // back into the queue three days later, and three days after that, for
  // ever. From the caller's side it looked exactly like the call had not
  // saved at all.
  if (!keys.length && !confirmed) return false;
  const params = [siteId];
  const sets = keys.map((k) => {
    params.push(intel[k]);
    return `${k} = $${params.length}`;
  });
  if (confirmed) {
    params.push(userId);
    sets.push('intel_verified_at = now()', `intel_by = $${params.length}`);
  }
  sets.push('updated_at = now()');
  await client.query(`UPDATE sites SET ${sets.join(', ')} WHERE id = $1`, params);

  // A name for whoever handles referrals is Contact named. Both the caller's
  // form and the practice sheet's intel edit land here, which is why the
  // stage hook is on this function rather than on each of those endpoints.
  // The four questions have their own endpoint and their own permission —
  // see src/routes/stageroutes.js.
  await stagestore.apply(client, siteId, {
    cause: opts.cause || (opts.callId ? 'call' : 'qualification'),
    call_id: opts.callId || null,
    user_id: userId || null,
  });
  return true;
}

router.patch('/sites/:id/intel', requireAuth, requirePermission('intel:write'), wrap(async (req, res) => {
  const id = Number(req.params.id);
  const site = await db.one('SELECT id, name FROM sites WHERE id = $1', [id]);
  if (!site) return res.status(404).json({ error: 'No such site.' });
  const intel = readIntel(req.body);
  if (!Object.keys(intel).length) return res.status(400).json({ error: 'Nothing to change.' });
  {
    const hit = nophi.first([intel.intel_note, intel.referral_contact, intel.best_window]);
    if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });
  }
  // Edited by hand rather than confirmed on a call: stamp it anyway, since
  // somebody did check something, but the call log stays the audit trail.
  const cleared = await db.tx(async (client) => {
    await applyIntel(client, id, intel, req.user.id, true);
    // Typed in rather than said on a call, but it means the same thing to a
    // rep standing outside: the practice comes off the routes that have not
    // set off yet.
    if (intel.visit_policy === 'no_reps' || intel.do_not_call === true) {
      return declined.clearFutureStops(client, id, todayIn());
    }
    return [];
  });

  if (cleared.length) {
    const people = await db.many("SELECT id FROM users WHERE active AND role = 'manager'");
    const ids = new Set(people.map((m) => m.id));
    for (const c of cleared) if (c.user_id) ids.add(Number(c.user_id));
    await notify.practiceDeclined({
      userIds: [...ids],
      actorId: req.user.id,
      name: site.name,
      dates: [...new Set(cleared.map((c) => c.date))],
      why: intel.do_not_call === true
        ? 'They asked not to be contacted.'
        : 'They do not see reps.',
    });
  }
  res.json({ ok: true, stops_cleared: cleared.length });
}));

// Put a practice back. A caller mishears, or an office changes its mind, and
// undoing it has to return the practice to scheduling rather than leave it in
// a state only the database knows how to escape.
//
// A manager's call, not a caller's: the caller is the person who recorded it,
// and "I think they meant something else" is a decision somebody else makes.
router.post('/sites/:id/undecline', requireAuth, requirePermission('sites:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const site = await db.one('SELECT id, name FROM sites WHERE id = $1', [id]);
    if (!site) return res.status(404).json({ error: 'No such site.' });
    const after = await db.tx((client) => declined.reverse(client, id));
    res.json({
      ok: true,
      site: site.name,
      visit_policy: after ? after.visit_policy : null,
      do_not_call: after ? after.do_not_call : null,
    });
  }));

// ---------------------------------------------------------------- queue ----

async function callFacts(today, horizonDays) {
  // Only the most recent call counts. A call-back date from three months ago
  // was either acted on or superseded; either way the latest call is the
  // current instruction, so it is the one that decides whether one is pending.
  const last = await db.many(
    `SELECT c.site_id,
            max(c.called_at)                                       AS last_call_at,
            count(*)::int                                          AS calls,
            (array_agg(c.callback_on ORDER BY c.called_at DESC))[1] AS callback_on,
            (array_agg(c.callback_at ORDER BY c.called_at DESC))[1] AS callback_at,
            (array_agg(c.outcome     ORDER BY c.called_at DESC))[1] AS last_outcome
       FROM calls c GROUP BY c.site_id`
  );
  // The next pending stop for each site inside the horizon: the reason a call
  // is urgent rather than merely useful.
  const routed = await db.many(
    `SELECT ps.site_id, min(p.plan_date) AS route_date
       FROM plan_stops ps
       JOIN day_plans p ON p.id = ps.plan_id
      WHERE ps.status = 'pending'
        AND p.plan_date >= $1::date
        AND p.plan_date <= $1::date + $2::int
      GROUP BY ps.site_id`,
    [today, horizonDays]
  );
  const facts = {};
  for (const r of last) {
    facts[r.site_id] = {
      last_call_at: r.last_call_at,
      calls: r.calls,
      callback_on: r.callback_on,
      callback_at: r.callback_at,
      last_outcome: r.last_outcome,
    };
  }
  for (const r of routed) {
    facts[r.site_id] = { ...(facts[r.site_id] || {}), route_date: r.route_date };
  }

  // Two things the queue cannot see from a site row, and both change what a
  // caller should say when the phone is answered.
  //
  // A stop carried over is a practice a rep tried to reach and could not —
  // ringing ahead is the whole reason it will go better next time. A booking
  // already made means the call is a confirmation, not a cold ask.
  const carried = await db.many(
    `SELECT DISTINCT ps.site_id FROM plan_stops ps
       JOIN day_plans p ON p.id = ps.plan_id
      WHERE ps.carried_over AND ps.status = 'pending' AND p.plan_date >= $1::date`,
    [today],
  );
  for (const r of carried) {
    facts[r.site_id] = { ...(facts[r.site_id] || {}), carried_over: true };
  }
  const bookedAhead = await db.many(
    `SELECT site_id, min(appointment_at) AS appointment_at FROM calls
      WHERE appointment_at IS NOT NULL AND appointment_at >= now()
      GROUP BY site_id`,
  );
  for (const r of bookedAhead) {
    facts[r.site_id] = { ...(facts[r.site_id] || {}), appointment_at: r.appointment_at };
  }
  return facts;
}

async function callingConfig() {
  return db.getSetting('calling', cq.DEFAULTS);
}

// --------------------------------------------- somebody is calling us back ---
//
// The phone rings, the caller has a number on the display and a person on
// the line, and has perhaps eight seconds to find out who this is and what
// we last said to them. Everything about this endpoint is built around that
// eight seconds.
//
// Matching on digits, because that is what the display shows and because
// the spreadsheet's punctuation is not the caller's problem: 513-555-0199,
// (513) 555-0199 and 5135550199 are one number. Four digits is enough to
// try — a caller reading the tail off a screen should not have to type ten.
router.get('/calls/incoming', requireAuth, requirePermission('calls:write'),
  wrap(async (req, res) => {
    const raw = String(req.query.q || '').trim();
    if (raw.length < 3) return res.json({ sites: [] });
    const digits = raw.replace(/[^0-9]/g, '');

    const sites = await db.many(
      `SELECT s.id, s.name, s.city, s.phone, s.tier,
              (SELECT count(*)::int FROM providers p
                WHERE p.site_id = s.id AND p.active) AS prescribers
         FROM sites s
        WHERE s.active
          AND ( ($1::text <> '' AND regexp_replace(s.phone, '[^0-9]', '', 'g') LIKE '%' || $1)
             OR ($2::text <> '' AND s.name ILIKE '%' || $2 || '%') )
        ORDER BY
          -- an exact number match first: that is almost always the one
          (regexp_replace(s.phone, '[^0-9]', '', 'g') = $1) DESC,
          s.name
        LIMIT 12`,
      [digits, digits ? '' : raw],
    );

    // What we last said to each of them, and which messages are still
    // unanswered. A message counts as open until something comes back or it
    // is 60 days old — after that "we left a voicemail" is not news.
    for (const site of sites) {
      site.open_messages = await db.many(
        `SELECT c.id, c.called_at, c.outcome, c.note, u.name AS who
           FROM calls c LEFT JOIN users u ON u.id = c.user_id
          WHERE c.site_id = $1 AND c.direction = 'out'
            AND c.outcome IN ('voicemail','no_answer')
            AND c.called_at > now() - interval '60 days'
            AND NOT EXISTS (SELECT 1 FROM calls a WHERE a.answers_call_id = c.id)
          ORDER BY c.called_at DESC LIMIT 5`,
        [site.id],
      );
      site.last_call = await db.one(
        `SELECT c.called_at, c.outcome, c.note, c.spoke_with, u.name AS who
           FROM calls c LEFT JOIN users u ON u.id = c.user_id
          WHERE c.site_id = $1 ORDER BY c.called_at DESC LIMIT 1`,
        [site.id],
      );
      site.router = await db.one(
        `SELECT name, role, phone FROM site_contacts
          WHERE site_id = $1 AND routes_referrals ORDER BY id LIMIT 1`,
        [site.id],
      );
    }
    res.json({ sites });
  }));

router.get('/calls/queue', requireAuth, requirePermission('calls:write'), wrap(async (req, res) => {
  const cfg = await callingConfig();
  const today = todayIn();
  const [sites, facts] = await Promise.all([
    listSites(),
    callFacts(today, Number(cfg.horizon_days || cq.DEFAULTS.horizon_days)),
  ]);
  // `now` is passed in rather than read inside the queue, which stays a pure
  // function. It is what decides whether a practice held until after lunch has
  // come back round yet.
  const queued = cq.buildQueue(sites, facts,
    { ...cfg, today, now: Date.now(), caller_id: req.user.id });
  const { items, skipped } = queued;

  let list = items;

  // A caller works the list they were given, the way a rep drives the route
  // they were given. The queue used to hand every caller the whole territory
  // the moment they signed in — a few hundred practices nobody had asked them
  // to ring — which makes assigning a list meaningless: there is no
  // difference between a batch of forty handed over on purpose and the pile
  // that was already sitting there.
  //
  // Today only a caller can reach this endpoint at all — calls:write is the
  // caller's alone, and a manager looking at this screen gets the progress
  // view instead. The role is checked anyway rather than assumed, so that
  // giving somebody else calls:write one day shows them the whole queue
  // rather than silently showing them nothing.
  const ownList = req.user.role === 'caller';
  let assignedCount = null;
  // Practices held back until a call-back hour comes round. Narrowed to this
  // caller's list for the same reason the queue is: three practices waiting
  // on somebody else's list is not news to them.
  let waiting = queued.waiting;
  if (ownList) {
    const mine = await db.many(
      'SELECT id FROM sites WHERE assigned_to = $1 AND active', [req.user.id]);
    const ids = new Set(mine.map((r) => r.id));
    assignedCount = ids.size;
    list = list.filter((i) => ids.has(i.site_id));
    waiting = waiting.filter((w) => ids.has(w.site_id));
  }

  if (req.query.zone) list = list.filter((i) => i.zone === req.query.zone);
  if (req.query.need) list = list.filter((i) => i.need.includes(String(req.query.need)));
  // 500 so a caller can pull the whole territory in one go; the whole list is
  // only a few hundred practices and it is already in memory here.
  const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 50));

  res.json({
    today,
    config: cfg,
    // Whether this is somebody's own list, and how much of it there is. The
    // screen needs both to tell "you have been given nothing yet" apart from
    // "you have worked through everything you were given".
    own_list: ownList,
    assigned: assignedCount,
    total: list.length,
    callbacks_due: list.filter((i) => i.bucket === 1).length,
    // Named and timed, not just counted. "3 call-backs due" is a number a
    // caller has to go and find; "Mason Family Practice 2:00 · Monroe
    // Internal Medicine 3:30" is the afternoon, and an hour somebody
    // promised is the one thing on this screen with a deadline on it.
    callbacks: list.filter((i) => i.bucket === 1).slice(0, 6).map((i) => ({
      site_id: i.site_id,
      name: i.name,
      at: i.callback_time || null,
    })),
    on_route_soon: list.filter((i) => i.bucket === 2).length,
    never_called: list.filter((i) => !i.calls).length,
    // Waiting on an hour rather than finished. Without this a queue that
    // empties at noon and fills itself at half past one looks like the app
    // losing the caller's list.
    waiting: waiting.length,
    waiting_until: waiting.length ? waiting[0].at : null,
    waiting_until_time: waiting.length ? cq.clockLabel(waiting[0].at) : null,
    skipped,
    items: list.slice(0, limit),
  });
}));

// One practice, in the same shape the queue hands out. For a practice that
// rang us back: it is in front of the caller whether or not the queue would
// have offered it today, and the log form decides what to ask from this
// item's `need`. Building a thinner object on the screen instead was the bug
// that had the form asking nothing at all.
router.get('/calls/item/:id', requireAuth, requirePermission('calls:write'), wrap(async (req, res) => {
  const siteId = Number(req.params.id);
  if (!Number.isInteger(siteId) || siteId <= 0) {
    return res.status(400).json({ error: `Which ${W().office}?` });
  }
  const cfg = await callingConfig();
  const today = todayIn();
  const [sites, facts] = await Promise.all([
    listSites(),
    callFacts(today, Number(cfg.horizon_days || cq.DEFAULTS.horizon_days)),
  ]);
  const queued = cq.buildQueue(sites, facts, {
    ...cfg, today, now: Date.now(), caller_id: req.user.id, always: [siteId],
  });
  const item = queued.items.find((i) => i.site_id === siteId) || null;
  if (!item) return res.status(404).json({ error: `No such ${W().office}.` });
  return res.json({ item, today });
}));

// --------------------------------------------------------------- logging ----

router.post('/calls', requireAuth, requirePermission('calls:write'), wrap(async (req, res) => {
  const b = req.body || {};
  const siteId = Number(b.site_id);
  if (!Number.isInteger(siteId) || siteId <= 0) return res.status(400).json({ error: 'Which site?' });
  const site = await db.one(
    'SELECT id, name, city, discovery_flagged_at FROM sites WHERE id = $1', [siteId]
  );
  if (!site) return res.status(404).json({ error: 'No such site.' });

  const outcome = String(b.outcome || '').trim();
  if (!Object.keys(cq.OUTCOMES).includes(outcome)) {
    return res.status(400).json({ error: `Outcome must be one of: ${Object.keys(cq.OUTCOMES).join(', ')}` });
  }

  // A call back can carry an hour as well as a day. Two shapes are accepted:
  // `callback_at` as a full instant, or `callback_on` plus `callback_time`
  // as a wall clock in the business timezone, which is what the form sends —
  // "13:30" means half past one where the pharmacy is, not where the server
  // is. `callback_on` is always written, because a dozen other screens read
  // it and none of them should have to change for this.
  let callbackOn = b.callback_on ? String(b.callback_on).slice(0, 10) : null;
  let callbackAt = null;

  if (b.callback_at) {
    const t = Date.parse(String(b.callback_at));
    if (!Number.isFinite(t)) {
      return res.status(400).json({ error: 'Call back time is not a time.' });
    }
    callbackAt = new Date(t).toISOString();
    if (!callbackOn) callbackOn = cq.asDay(callbackAt);
  }

  if (callbackOn && !isDateString(callbackOn)) {
    return res.status(400).json({ error: 'Call back date must be YYYY-MM-DD.' });
  }

  if (!callbackAt && b.callback_time && callbackOn) {
    callbackAt = atBusinessTime(callbackOn, String(b.callback_time));
    if (!callbackAt) {
      return res.status(400).json({ error: 'Call back time must be HH:MM, like 13:30.' });
    }
  }

  if (outcome === 'callback' && !callbackOn) {
    return res.status(400).json({ error: 'A call back needs a date.' });
  }

  // A time already past is not a time to call back at — it would put the
  // practice straight back at the top of the queue, which is the behaviour
  // this whole field exists to stop.
  if (callbackAt && Date.parse(callbackAt) <= Date.now()) {
    return res.status(400).json({ error: 'That time has already passed. Pick a later one.' });
  }

  let appointmentAt = null;
  if (b.appointment_at) {
    const t = new Date(b.appointment_at);
    if (Number.isNaN(t.getTime())) return res.status(400).json({ error: 'That appointment time is not a date.' });
    appointmentAt = t.toISOString();
  }

  const minutes = b.minutes == null || b.minutes === '' ? null
    : Math.max(0, Math.min(240, Number(b.minutes) || 0));

  // Same rule as every other free-text box in the app. intel_note is in here
  // too: it is the box that ends up on the practice card, where a rep reads
  // it at the door, and it is as easy to paste a fax line into as any other.
  {
    const hit = nophi.first([
      b.note, b.next_action, b.spoke_with, (b.intel || {}).intel_note,
    ]);
    if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });
  }

  const intel = readIntel(b.intel || {});
  // Asked not to be called is an instruction, not a note. Honour it here so it
  // cannot be lost by a caller who forgets to tick the box.
  if (outcome === 'refused') intel.do_not_call = true;

  const contact = b.contact && (text(b.contact.name, 80) ? {
    name: text(b.contact.name, 80),
    role: text(b.contact.role, 60),
    phone: text(b.contact.phone, 40),
    email: text(b.contact.email, 120),
    notes: text(b.contact.notes, 300),
    // Found out on the call, which is the only moment anybody knows it. At a
    // practice with thirty prescribers this is the answer to the whole
    // practice, and asking a caller to go and tick a box on another screen
    // afterwards is asking for it to be lost.
    routes_referrals: b.contact.routes_referrals === true
      || b.contact.routes_referrals === 'true' || b.contact.routes_referrals === '1',
  } : null);

  // Did this call turn the practice into something worth a visit? That is the
  // question the manager is actually waiting on, and only the caller can
  // answer it, so it is recorded on the call and promoted to the site.
  const lead = b.lead == null || b.lead === '' ? null : String(b.lead);
  if (lead && !LEAD_STATES.includes(lead)) {
    return res.status(400).json({ error: `"${lead}" is not a prospect state.` });
  }
  // A practice that asked not to be called is not a lead, whatever was ticked.
  const effectiveLead = outcome === 'refused' ? 'dead' : lead;

  // Only for no_answer_limit: how many unanswered calls in a row are a fair go.
  const cfg = await callingConfig();

  // Which way the call went, and — when it came in — which voicemail
  // brought it. Everything logged before this existed was outbound, which
  // is what it all was.
  const inbound = b.direction === 'in';
  let answers = null;
  if (inbound && b.answers_call_id != null) {
    const vm = await db.one(
      `SELECT id, site_id FROM calls
        WHERE id = $1 AND direction = 'out' AND outcome IN ('voicemail','no_answer')`,
      [Number(b.answers_call_id)],
    );
    if (!vm) return res.status(400).json({ error: 'That is not a message we left.' });
    if (vm.site_id !== siteId) {
      return res.status(400).json({ error: `That message was left at a different ${W().office}.` });
    }
    answers = vm.id;
  }
  if (!inbound && b.answers_call_id != null) {
    return res.status(400).json({ error: 'Only a call that came in can answer a message.' });
  }

  const result = await db.tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO calls (site_id, user_id, outcome, spoke_with, contact_role, note,
                          next_action, callback_on, callback_at, appointment_at, minutes,
                          lead, direction, answers_call_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING id, called_at`,
      [siteId, req.user.id, outcome, text(b.spoke_with, 80), text(b.contact_role, 60),
       text(b.note, 1000), text(b.next_action, 300), callbackOn, callbackAt, appointmentAt,
       minutes, effectiveLead, inbound ? 'in' : 'out', answers]
    );
    const confirmed = CONFIRMS.has(outcome);
    await applyIntel(client, siteId, intel, req.user.id, confirmed, { callId: rows[0].id });

    // The number works and the practice is not at the address on the list.
    // Flag it so no rep is sent there, and carry across whatever the caller
    // was told — the manager is the one who can actually change an address.
    if (outcome === 'wrong_address') {
      await client.query(
        `UPDATE sites SET addr_suspect_at = now(), addr_suspect_by = $2,
                          addr_suspect_note = $3, updated_at = now()
           WHERE id = $1`,
        [siteId, req.user.id, text(b.note, 500) || text(b.next_action, 300) || null],
      );
    }

    if (effectiveLead) {
      await client.query(
        `UPDATE sites SET lead = $2, lead_at = now(), lead_by = $3, lead_note = $4,
                          updated_at = now()
           WHERE id = $1`,
        [siteId, effectiveLead, req.user.id, text(b.next_action, 300) || text(b.note, 300)]
      );
    }
    // The manager's request is finished once the practice has been called.
    // Clearing it here is what keeps a manager's list from filling with work
    // already done, and it is why the caller never has to tick anything off.
    //
    // The request is the note and the date wanted by. Who the practice belongs
    // to is not the request, and it is not finished: a caller's queue is the
    // list they were given, so clearing assigned_to here would take the
    // practice off their list the moment they rang it — including a practice
    // that just asked to be called back on Thursday, which would then be on
    // nobody's list at all. Ownership stays until a manager moves it.
    await client.query(
      `UPDATE sites SET assign_note = NULL, assign_due = NULL
         WHERE id = $1 AND assigned_to IS NOT NULL
           AND (assign_note IS NOT NULL OR assign_due IS NOT NULL)`,
      [siteId]
    );

    if (contact) {
      // One per practice, same as the site screen: two people both marked as
      // the one every referral goes through is the same as nobody marked.
      if (contact.routes_referrals) {
        await client.query(
          'UPDATE site_contacts SET routes_referrals = false WHERE site_id = $1 AND routes_referrals',
          [siteId]
        );
      }
      await client.query(
        `INSERT INTO site_contacts
           (site_id, name, role, phone, email, notes, routes_referrals, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [siteId, contact.name, contact.role, contact.phone, contact.email, contact.notes,
         !!contact.routes_referrals, req.user.id]
      );
    }
    // Was this the third call in a row nobody answered? Judged in the same
    // transaction as the call itself, so the log and the flag cannot disagree.
    const strikes = await discovery.afterCall(client, siteId, cfg.no_answer_limit);

    // A practice that has just said "do not contact us", or "we do not see
    // reps", comes off every route that has not set off yet — in this same
    // transaction, so a recorded refusal and the stops it clears can never
    // disagree. A day already in progress is left alone.
    const refused = outcome === 'refused';
    const noReps = intel.visit_policy === 'no_reps';
    let cleared = [];
    let voided = [];
    if (refused || noReps) {
      if (refused) {
        // "Asked not to be called" is about the phone, but a practice that
        // wants no contact wants no visits either, and nothing else would
        // ever stop a rep driving there.
        await client.query(
          `UPDATE sites SET visit_policy = 'no_reps', updated_at = now() WHERE id = $1`,
          [siteId]
        );
      }
      cleared = await declined.clearFutureStops(client, siteId, todayIn());
      voided = await declined.bookingsAhead(client, siteId, todayIn());
    }
    return { ...rows[0], ...strikes, cleared, voided, declined: refused || noReps };
  });

  if (appointmentAt) {
    events.emit('appointment.booked', {
      call_id: result.id,
      site_id: siteId,
      user_id: req.user.id,
      appointment_at: appointmentAt,
      // What kind of visit was booked, in the caller's own words. A
      // lunch-and-learn is a different thing from a drop-in, and only the
      // listener knows whether it cares.
      kind: text(b.appointment_kind, 40) || null,
    });
  }

  // A visit booked onto a day a rep is already out goes onto that route, now.
  //
  // The caller picked the day off a list of routes that exist, told the
  // practice a rep would be there at ten, and then the rep's Tuesday did not
  // have them on it — because until a manager pressed "put it on a route" on
  // another screen, or the week was rebuilt, the booking was only a row in
  // the calls table. The practice is expecting somebody; the route should
  // say so without anybody being asked.
  //
  // Only onto a route in the practice's own cluster, and only one that has
  // not been started. A booking on a day the rep is forty miles away is a
  // decision for a manager, not something to quietly wedge into their
  // morning — that one still goes to the "booked, no route under it" list.
  let placed = null;
  if (appointmentAt) {
    placed = await db.tx(async (client) => {
      const { rows } = await client.query(
        `SELECT p.id, p.user_id,
                to_char($2::timestamptz AT TIME ZONE $3, 'YYYY-MM-DD') AS day,
                count(ps.id) FILTER (WHERE ps.status <> 'pending')::int AS started,
                count(ps.id)::int AS stops,
                bool_or(ps.site_id = $1) AS already
           FROM day_plans p
           LEFT JOIN plan_stops ps ON ps.plan_id = p.id
          WHERE p.plan_date = ($2::timestamptz AT TIME ZONE $3)::date
            AND (p.cluster_id = (SELECT cluster_id FROM sites WHERE id = $1)
                 OR EXISTS (SELECT 1 FROM plan_stops ps2
                              JOIN sites s2 ON s2.id = ps2.site_id
                             WHERE ps2.plan_id = p.id
                               AND s2.cluster_id = (SELECT cluster_id FROM sites WHERE id = $1)))
          GROUP BY p.id, p.user_id
          ORDER BY p.id
          LIMIT 1`,
        [siteId, appointmentAt, businessTz()]
      );
      if (!rows.length) return null;
      const plan = rows[0];
      if (plan.started > 0) return null;
      const at = new Date(appointmentAt).toLocaleTimeString('en-GB',
        { timeZone: businessTz(), hour: '2-digit', minute: '2-digit' });
      if (plan.already) {
        // Already on the route as a walk-in. It is an appointment now, and
        // the hour is the whole difference between the two.
        await client.query(
          'UPDATE plan_stops SET anchor_at = $3 WHERE plan_id = $1 AND site_id = $2',
          [plan.id, siteId, at]
        );
        return { plan_id: plan.id, user_id: plan.user_id, date: plan.day, at, added: false };
      }
      await client.query(
        `INSERT INTO plan_stops (plan_id, site_id, seq, anchor_at)
         VALUES ($1, $2, $3, $4)`,
        [plan.id, siteId, plan.stops + 1, at]
      );
      return { plan_id: plan.id, user_id: plan.user_id, date: plan.day, at, added: true };
    });
  }

  // The rep whose day just gained a practice.
  //
  // They did not agree to this and were not in the room when it happened. It
  // mattered less when a manager had to put the booking on the route by hand
  // and could mention it; now a practice can appear on tomorrow with an hour
  // attached, and the person driving should hear that from the app rather
  // than from the stop list at half eight.
  if (placed && placed.user_id && placed.user_id !== req.user.id) {
    await notify.visitBooked({
      userId: placed.user_id,
      actorId: req.user.id,
      name: site.name,
      date: placed.date,
      at: placed.at,
    });
  }

  // A visit booked for a day whose routes already exist lands nowhere unless
  // somebody is told. Only inside the horizon the schedule covers: a booking
  // three months out will be picked up by the builder when that week is laid
  // out, and a notice about it now is noise.
  //
  // Skipped when it has just been put on a route above: appts.unrouted would
  // no longer find it anyway, and there is nothing left for a manager to do.
  if (appointmentAt && !placed) {
    const horizon = Number(cfg.appointment_notice_days || 14);
    const loose = await appts.unrouted(todayIn(), horizon);
    const mine = loose.find((x) => Number(x.call_id) === Number(result.id));
    if (mine) {
      const who = await appts.repsFor(mine.date, mine.zone_id);
      const managers = await db.many("SELECT id FROM users WHERE active AND role = 'manager'");
      await notify.appointmentOffRoute({
        managerIds: managers.map((m) => m.id),
        actorId: req.user.id,
        name: site.name,
        date: mine.date,
        time: mine.time,
        // Only when there is exactly one obvious answer. Two reps working
        // that zone is a decision, not a tap.
        rep: who.length === 1 ? who[0].rep : null,
      });
    }
  }

  // The reps whose day just changed, and the managers. Also when a booking
  // was voided but no stop existed: somebody had agreed to a time, and that
  // not happening is news even if nobody had been routed to it yet.
  if (result.declined && (result.cleared.length || result.voided.length)) {
    const people = await db.many("SELECT id FROM users WHERE active AND role = 'manager'");
    const ids = new Set(people.map((m) => m.id));
    for (const c of result.cleared) if (c.user_id) ids.add(Number(c.user_id));
    await notify.practiceDeclined({
      userIds: [...ids],
      actorId: req.user.id,
      name: site.name,
      dates: [...new Set(result.cleared.map((c) => c.date))],
      why: [
        outcome === 'refused'
          ? 'They asked not to be contacted.'
          : 'They told us they do not see reps.',
        result.voided.length
          ? `A visit they had agreed to on ${result.voided[0].date} at `
            + `${result.voided[0].time} will not happen.`
          : null,
      ].filter(Boolean).join(' '),
    });
  }

  // Somebody has to decide what happens to a practice the phone cannot reach,
  // and that somebody is not the caller — their next move is the next number.
  if (result.flagged) {
    const managers = await db.many("SELECT id FROM users WHERE active AND role = 'manager'");
    await notify.needsDiscoveryVisit({
      managerIds: managers.map((m) => m.id),
      actorId: req.user.id,
      siteId,
      name: site.name,
      city: site.city,
      tries: result.streak,
    });
  }

  res.status(201).json({
    id: result.id,
    called_at: result.called_at,
    confirmed_intel: CONFIRMS.has(outcome) && Object.keys(intel).length > 0,
    lead: effectiveLead,
    site: site.name,
    // What the caller needs to see: how many times in a row this has gone
    // unanswered, and whether that is now somebody else's problem.
    unanswered_in_a_row: result.streak,
    flagged_for_visit: !!result.flagged,
    // what this call took off somebody's route, so the caller's screen can
    // say so rather than leaving them to wonder
    stops_cleared: result.cleared.length,
    cleared_dates: [...new Set(result.cleared.map((c) => c.date))],
    // bookings this practice had agreed to that nobody will act on now
    bookings_voided: result.voided.map((v) => `${v.date} ${v.time}`),
    // Whether the visit just booked went straight onto a route, so the
    // caller's screen can say "Sam has them at 10:30 on Tuesday" rather than
    // leaving them to hope somebody notices.
    booked_onto_route: placed || null,
  });
}));

// ------------------------------------------------ the day-before call ----
//
// A booking made a fortnight ago is the thing most likely to have quietly
// evaporated. The cheapest fix in the whole program is a phone call the
// afternoon before, and this is the list for it.

const CONFIRMATIONS = {
  confirmed: 'Still on',
  moved: 'They want a different day',
  no_answer: 'Nobody picked up',
};

router.get('/calls/confirm', requireAuth, requirePermission('calls:read:all'),
  wrap(async (req, res) => {
    // Tomorrow by default, because that is what the list is for. A date can
    // be asked for, so a caller who did not get to it yesterday still can.
    const date = isDateString(req.query.date)
      ? String(req.query.date).slice(0, 10)
      : new Date(Date.parse(`${todayIn()}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
    const items = await appts.toConfirm(date);
    res.json({
      date,
      outcomes: CONFIRMATIONS,
      items,
      left: items.filter((i) => !i.confirmation).length,
    });
  }));

// Fire the five-o'clock nudge by hand. Exists so it can be tested without
// waiting for five o'clock, and so a manager can send it on a day when
// everybody was out.
router.post('/calls/confirm-sweep', requireAuth, requirePermission('calls:read:all'),
  wrap(async (req, res) => {
    res.json(await dayBefore.sweep({ notify, force: true }));
  }));

// The answer. A call row like any other, so it shows in the history and in
// the counts — with the booking it is about, and what the practice said.
router.post('/calls/confirm/:id', requireAuth, requirePermission('calls:write'),
  wrap(async (req, res) => {
    const bookingId = Number(req.params.id);
    const answer = String((req.body || {}).confirmation || '').trim();
    if (!CONFIRMATIONS[answer]) {
      return res.status(400).json({
        error: `Say what they said: ${Object.keys(CONFIRMATIONS).join(', ')}.`,
      });
    }
    const booking = await db.one(
      `SELECT c.id, c.site_id, c.appointment_at, s.name AS site_name,
              to_char(c.appointment_at AT TIME ZONE $2, 'YYYY-MM-DD') AS date,
              to_char(c.appointment_at AT TIME ZONE $2, 'HH24:MI')    AS time
         FROM calls c JOIN sites s ON s.id = c.site_id
        WHERE c.id = $1 AND c.appointment_at IS NOT NULL`,
      [bookingId, zone.get()]
    );
    if (!booking) return res.status(404).json({ error: 'No such booking.' });
    // Confirming a day that has gone is not a thing anybody means to do, and
    // the call it would write would sit in the log looking like work.
    if (booking.date < todayIn()) {
      return res.status(409).json({
        error: `That visit was ${booking.date} — there is nothing left to confirm.`,
      });
    }

    // Pressing a button twice is one tap and a slow connection. The same
    // answer again changes nothing and tells nobody; a different answer is a
    // practice that rang back, which is a real thing and goes through.
    const already = await db.one(
      `SELECT id, confirmation FROM calls
        WHERE confirms_call_id = $1 AND confirmation IS NOT NULL
        ORDER BY called_at DESC LIMIT 1`,
      [bookingId]
    );
    if (already && already.confirmation === answer) {
      return res.json({
        id: already.id, confirmation: answer, booking: bookingId, already_recorded: true,
      });
    }

    const row = await db.one(
      `INSERT INTO calls (site_id, user_id, outcome, note, confirms_call_id, confirmation)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, called_at`,
      [booking.site_id, req.user.id,
        answer === 'no_answer' ? 'no_answer' : 'reached',
        text((req.body || {}).note, 500), bookingId, answer]
    );

    events.emit('appointment.confirmed', {
      call_id: row.id,
      booking_call_id: bookingId,
      site_id: booking.site_id,
      user_id: req.user.id,
      appointment_at: booking.appointment_at,
      confirmation: answer,
    });

    // A booking that moved leaves a hole in somebody's day, and the person
    // who has to fill it is the manager. Confirmed needs no notice: that is
    // the expected answer, and a notice for every expected answer is how a
    // notification list becomes wallpaper.
    if (answer === 'moved') {
      const managers = await db.many("SELECT id FROM users WHERE active AND role = 'manager'");
      const who = await appts.repsFor(booking.date, null);
      await notify.appointmentMoved({
        managerIds: managers.map((m) => m.id),
        actorId: req.user.id,
        name: booking.site_name,
        date: booking.date,
        time: booking.time,
        rep: who.length === 1 ? who[0].rep : null,
      });
    }
    res.status(201).json({ id: row.id, confirmation: answer, booking: bookingId });
  }));

// --------------------------------------------------- nobody ever answers ----
//
// Practices the phone has given up on. A short list, and every row on it is a
// decision waiting: find a better number, send a rep, or say keep dialing.

const DISCOVERY_SELECT = `
  SELECT s.id, s.name, s.city, s.phone, s.zip,
         s.discovery_flagged_at AS flagged_at,
         s.discovery_flag_tries AS tries,
         z.name AS zone,
         (SELECT count(*)::int FROM calls c WHERE c.site_id = s.id)      AS attempts,
         (SELECT max(c.called_at) FROM calls c WHERE c.site_id = s.id)   AS last_try,
         (SELECT max(v.checked_in_at) FROM visits v
           WHERE v.site_id = s.id AND v.status = 'complete')             AS last_visit_at
    FROM sites s
    LEFT JOIN zones z ON z.id = s.zone_id
   WHERE s.discovery_flagged_at IS NOT NULL AND s.active
   ORDER BY s.discovery_flagged_at`;

router.get('/calls/discovery', requireAuth, requirePermission('calls:read:all'),
  wrap(async (req, res) => {
    res.json(await db.many(DISCOVERY_SELECT));
  }));

// Keep dialing. A manager's call, not the caller's — the caller is the person
// whose morning the rule just protected, and not the person who should be able
// to switch it off.
//
// It does not need a reason. The reason is almost always "I found a better
// number", and a required box nobody reads is how a one-tap decision becomes
// a form people avoid.
router.post('/sites/:id/discovery/clear', requireAuth, requirePermission('calls:assign'),
  wrap(async (req, res) => {
    const siteId = Number(req.params.id);
    const site = await db.one(
      'SELECT id, name, discovery_flagged_at FROM sites WHERE id = $1', [siteId]
    );
    if (!site) return res.status(404).json({ error: 'No such site.' });
    const lifted = await discovery.clear(db, siteId, req.user.id);
    res.json({
      ok: true,
      site: site.name,
      // false when it was not flagged in the first place — two managers
      // pressing the same button is not an error.
      cleared: lifted,
    });
  }));

// ------------------------------------------------------------ assigning ----
//
// A manager picks practices and hands them to a caller. The queue then floats
// those to the very top for that caller — above the callbacks, because a
// manager asking for something today outranks the queue's own judgement — and
// they drop off the moment the call is logged.

const LEAD_STATES = ['none', 'maybe', 'lead', 'dead'];

router.post('/calls/assign', requireAuth, requirePermission('calls:assign'), wrap(async (req, res) => {
  const b = req.body || {};
  const ids = Array.isArray(b.site_ids) ? b.site_ids.map(Number).filter(Number.isInteger) : [];
  if (!ids.length) return res.status(400).json({ error: `Pick at least one ${W().office}.` });
  if (ids.length > 200) return res.status(400).json({ error: 'That is more than one caller can work. Try 200 or fewer.' });

  const userId = b.user_id == null ? null : Number(b.user_id);
  if (userId !== null) {
    const who = await db.one('SELECT id, role, active FROM users WHERE id = $1', [userId]);
    if (!who || !who.active) return res.status(400).json({ error: 'No such person.' });
    if (!auth.can(who.role, 'calls:write')) {
      return res.status(400).json({ error: `${/^[aeiou]/i.test(who.role) ? "An" : "A"} ${who.role} has no call queue to add to.` });
    }
  }

  let due = null;
  if (b.due) {
    if (!isDateString(b.due)) return res.status(400).json({ error: 'That due date is not a date.' });
    due = b.due;
  }

  // Unassigning is the same call with user_id null, so a manager can take
  // work back without a second endpoint.
  const { rowCount } = await db.query(
    userId === null
      ? `UPDATE sites SET assigned_to = NULL, assigned_by = NULL, assigned_at = NULL,
                          assign_note = NULL, assign_due = NULL
           WHERE id = ANY($1::int[])`
      : `UPDATE sites SET assigned_to = $2, assigned_by = $3, assigned_at = now(),
                          assign_note = $4, assign_due = $5
           WHERE id = ANY($1::int[]) AND active`,
    userId === null ? [ids] : [ids, userId, req.user.id, text(b.note, 300), due]
  );
  // Handing a caller a list only works if they know it arrived. Taking work
  // back is not announced — nothing has been added to their day.
  if (userId !== null && rowCount) {
    await notify.callsAssigned({
      userId,
      actorId: req.user.id,
      count: rowCount,
      due,
      note: text(b.note, 300),
    });
  }
  res.json({ assigned: rowCount, user_id: userId });
}));

/**
 * Who has what.
 *
 * Assigning practices to a caller has worked from the start and there was no
 * way to look at the result. A manager could hand somebody forty practices and
 * the only trace of it was the caller's own screen, which the manager cannot
 * see — so "what did I give Nora, and is she through it" had no answer, and
 * neither did "take that one off her list, she is out on Thursday".
 *
 * One row per caller, with their list under it, each practice carrying enough
 * to decide whether it should still be there: when it was handed over, by
 * whom, with what instruction, and whether it has been rung since.
 */
router.get('/calls/assigned', requireAuth, requirePermission('calls:assign'),
  wrap(async (req, res) => {
    const only = req.query.user_id == null ? null : Number(req.query.user_id);

    const people = await db.many(
      `SELECT id, name, email, active FROM users
        WHERE role = 'caller' AND ($1::int IS NULL OR id = $1)
        ORDER BY active DESC, name`,
      [Number.isInteger(only) ? only : null]
    );

    // Everything assigned, in one query rather than one per caller: the list
    // is a few hundred rows at most and a loop of queries here would be the
    // slowest thing on the page.
    const rows = await db.many(
      `SELECT s.id, s.name, s.city, s.zip, s.tier, s.assigned_to, s.assigned_at,
              s.assign_note, s.assign_due, s.phone,
              z.name AS zone,
              u.name AS assigned_by_name,
              c.called_at AS last_call_at, c.outcome AS last_outcome,
              (c.called_at IS NOT NULL AND c.called_at >= s.assigned_at) AS rung_since
         FROM sites s
         LEFT JOIN zones z ON z.id = s.zone_id
         LEFT JOIN users u ON u.id = s.assigned_by
         LEFT JOIN LATERAL (
           SELECT called_at, outcome FROM calls
            WHERE site_id = s.id ORDER BY called_at DESC LIMIT 1) c ON TRUE
        WHERE s.assigned_to IS NOT NULL AND s.active
          AND ($1::int IS NULL OR s.assigned_to = $1)
        ORDER BY s.assign_due NULLS LAST, s.assigned_at DESC, s.name`,
      [Number.isInteger(only) ? only : null]
    );

    const today = todayIn();
    const byUser = new Map();
    for (const r of rows) {
      const list = byUser.get(r.assigned_to) || [];
      list.push({ ...r, assign_due: r.assign_due ? cq.asDay(r.assign_due) : null });
      byUser.set(r.assigned_to, list);
    }

    const callers = people.map((p) => {
      const sites = byUser.get(p.id) || [];
      return {
        id: p.id,
        name: p.name,
        email: p.email,
        active: p.active,
        total: sites.length,
        // Not rung since it was handed over: the only one of these numbers
        // that is a backlog rather than the size of their territory.
        unrung: sites.filter((s) => !s.rung_since).length,
        overdue: sites.filter((s) => s.assign_due && s.assign_due < today && !s.rung_since).length,
        with_note: sites.filter((s) => s.assign_note).length,
        sites,
      };
    });

    // Practices handed to somebody who has since been removed from the app.
    // Their list is nobody's list, and it would otherwise be invisible.
    const orphaned = await db.one(
      `SELECT count(*)::int AS n FROM sites s JOIN users u ON u.id = s.assigned_to
        WHERE s.active AND NOT u.active`
    );

    res.json({ callers, orphaned: (orphaned && orphaned.n) || 0, today });
  }));

// What a manager is waiting to see: practices the phone has warmed up.
// Hand out a batch, the way routes are handed out.
//
// Assigning by ticking boxes works for three practices and falls apart at
// forty: a manager giving somebody a fortnight of calling was clicking forty
// checkboxes across three pages of a list, and the one they missed was
// indistinguishable from the one they meant to leave out.
//
// So this takes the criteria instead of the ids — a caller, how many, and
// which practices to draw from — and picks the highest-scoring that match, the
// same way the schedule generator picks stops for a rep. preview: true answers
// with exactly what it would do and changes nothing, because handing somebody
// forty calls is not a thing to find out about afterwards.

// The clusters a batch could be handed out by, with how many practices in
// each would actually go over.
//
// A cluster is the finer grain under a zone — about forty of them, median
// five practices, most under four miles across — and it is already the unit
// reps are scheduled by. Handing a caller a cluster a fortnight before a rep
// drives there means the rep arrives to names rather than front desks.
//
// The count uses callPool with the caller and filters the manager has
// already chosen, so the number beside a cluster is exactly what pressing the
// button would hand over. Counting any other way produces a list that lies by
// a few practices and stops being trusted.
router.get('/calls/clusters', requireAuth, requirePermission('calls:assign'),
  wrap(async (req, res) => {
    const q = req.query || {};
    const userId = Number(q.user_id) || 0;
    const tier = String(q.tier || '').split(',').map((x) => x.trim()).filter(Boolean);

    const sites = await listSites();
    const pool = callPool(sites, {
      call_state: q.call_state,
      zone: q.zone || null,
      therapy: q.therapy || null,
      tier,
      userId,
    });

    const toCall = new Map();
    for (const s of pool) {
      if (!s.cluster_id) continue;
      toCall.set(s.cluster_id, (toCall.get(s.cluster_id) || 0) + 1);
    }

    // A cluster's county is whichever one most of its practices are in.
    // Clusters are built from coordinates and a few straddle a county line,
    // so there is no single right answer — the majority is the one a person
    // would name if you pointed at the circle.
    const zoneOf = new Map();
    const tally = new Map();
    for (const s of sites) {
      if (!s.cluster_id || !s.zone) continue;
      const k = `${s.cluster_id}|${s.zone}`;
      tally.set(k, (tally.get(k) || 0) + 1);
    }
    for (const [k, n] of tally) {
      const [cid, zone] = k.split('|');
      const best = zoneOf.get(Number(cid));
      if (!best || n > best.n) zoneOf.set(Number(cid), { zone, n });
    }

    const rows = await db.many(
      `SELECT cl.id, cl.label, cl.n_sites,
              max(v.checked_in_at) AS last_visit_at
         FROM clusters cl
         LEFT JOIN sites s ON s.cluster_id = cl.id AND s.active
         LEFT JOIN visits v ON v.site_id = s.id AND v.checked_in_at IS NOT NULL
        WHERE cl.active
        GROUP BY cl.id
        ORDER BY cl.label`,
    );

    const clusters = rows.map((r) => ({
      id: r.id,
      label: r.label,
      n_sites: Number(r.n_sites) || 0,
      zone: (zoneOf.get(r.id) || {}).zone || null,
      to_call: toCall.get(r.id) || 0,
      // What is true and stored, rather than what a rotation might do: the
      // rotation deals clusters to days on the fly and never writes down
      // which cluster landed on which date, so "a rep is due here on the
      // 9th" is not a fact this app holds.
      last_visit_at: r.last_visit_at || null,
    }));

    // A cluster with nothing to call is noise in a list of forty.
    const withWork = clusters.filter((c) => c.to_call > 0);
    res.json({
      clusters: withWork,
      empty: clusters.length - withWork.length,
      // Practices with no cluster at all — no usable coordinates — so the
      // manager can see they are not reachable this way and use a zone or
      // the top-of-the-list batch instead.
      unclustered: pool.filter((s) => !s.cluster_id).length,
      total_to_call: pool.length,
    });
  }));

// Which practices are fair game for a caller, under one set of filters.
//
// Pulled out of the batch handler because the cluster list has to count with
// exactly the same rules. A cluster that says "7 to call" and then hands over
// five is worse than a cluster that says nothing: the manager stops trusting
// the screen and goes back to counting by hand.
//
// `userId` matters even for a count. The pool leaves out practices already on
// somebody else's list, so "how many are there" has a different answer
// depending on who you are about to give them to.
// One value, a list, or nothing. The screens send lists; older callers and
// the tests send a single value, and both have to keep working.
const asList = (v) => (Array.isArray(v) ? v : (v == null || v === '' ? [] : [v]));

function callPool(sites, opt = {}) {
  const userId = Number(opt.userId) || 0;
  let pool = (sites || []).filter((s) => s.active !== false && !s.do_not_call);

  const state = String(opt.call_state || 'uncalled');
  if (state === 'uncalled') pool = pool.filter((s) => !s.intel_verified_at);
  else if (state === 'maybe') pool = pool.filter((s) => s.lead === 'maybe');
  else if (state === 'lead') pool = pool.filter((s) => s.lead === 'lead');
  else if (state === 'stale') {
    pool = pool.filter((s) => s.intel_verified_at
      && (Date.now() - new Date(s.intel_verified_at).getTime()) > 180 * 86400000);
  }

  // Zones and clusters both arrive as lists now, because a batch is built
  // up a piece at a time: two clusters here, a whole county there. They are
  // OR'd against each other and against nothing else — a practice is in the
  // basket if it is in any chosen cluster or any chosen zone. Tier and call
  // state then narrow whatever that came to.
  const zones = asList(opt.zone).map(String);
  const clusters = asList(opt.cluster_id).map(Number).filter(Number.isInteger);
  if (zones.length || clusters.length) {
    pool = pool.filter((s) => zones.includes(String(s.zone))
      || clusters.includes(Number(s.cluster_id)));
  }
  // Tiers arrive as a list because A-and-B together is the usual want. An
  // empty list means no tier filter, not "no tiers" — otherwise clearing the
  // chips would silently match nothing.
  const tiers = asList(opt.tier).map((x) => String(x).toUpperCase()).filter(Boolean);
  if (tiers.length) pool = pool.filter((s) => tiers.includes(String(s.tier || '').toUpperCase()));

  if (opt.therapy) {
    pool = pool.filter((s) => Number(((s.therapy_mix || {})[opt.therapy] || {}).providers || 0) > 0);
  }
  // Nothing to dial is not work. Handing somebody a practice with no number
  // is handing them a dead end they have to work out for themselves.
  pool = pool.filter((s) => s.phone);
  // Somebody else is already on it.
  pool = pool.filter((s) => !s.assigned_to || Number(s.assigned_to) === userId);
  return pool;
}

router.post('/calls/assign/bulk', requireAuth, requirePermission('calls:assign'),
  wrap(async (req, res) => {
    const b = req.body || {};
    const preview = b.preview === true;

    // Required even for a preview, and not only to be strict: the pool leaves
    // out practices already on somebody else's list, so "what would go over"
    // is a different answer for different people. Checked as an integer before
    // it reaches the database, because Number(undefined) is NaN and Postgres
    // answers an int parameter of NaN with a 500 rather than an empty row.
    const userId = Number(b.user_id);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ error: 'Pick who this is for.' });
    }
    const u = await db.one('SELECT id, name, role, active FROM users WHERE id = $1', [userId]);
    if (!u || !u.active) return res.status(400).json({ error: 'Pick who this is for.' });
    if (u.role !== 'caller') {
      return res.status(400).json({ error: `${u.name} is a ${u.role}, not a caller.` });
    }
    req.callerRow = u;

    const count = Math.max(1, Math.min(200, Number(b.count) || 25));
    // Every cluster named has to exist, otherwise a stale id from a rebuilt
    // list quietly matches nothing and the batch reads as "all done".
    const wantClusters = asList(b.cluster_id).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (wantClusters.length) {
      const found = await db.many(
        'SELECT id, label FROM clusters WHERE active AND id = ANY($1::int[]) ORDER BY rank NULLS LAST, label',
        [wantClusters]);
      if (found.length !== wantClusters.length) {
        return res.status(400).json({ error: 'That basket has a cluster that is no longer on the list.' });
      }
      req.clusterRows = found;
    }
    const due = b.due ? String(b.due).slice(0, 10) : null;
    if (due && !isDateString(due)) {
      return res.status(400).json({ error: 'The date wanted by must be YYYY-MM-DD.' });
    }

    // The same pool the one-at-a-time list draws from, and the same one the
    // cluster list counts with, so a number on screen and the batch behind it
    // can never disagree.
    const pool = callPool(await listSites(), { ...b, userId });

    const matched = pool.length;
    // Picking a cluster means the cluster. A count box next to a 7-practice
    // cluster implies you might want 25 of them, which nobody does.
    const picked = (wantClusters.length || asList(b.zone).length)
      ? pool
      : pool
        .sort((x, y) => (Number(y.score) || 0) - (Number(x.score) || 0))
        .slice(0, count);

    const body = {
      matched,
      picked: picked.length,
      short: picked.length < count,
      to: req.callerRow ? { id: req.callerRow.id, name: req.callerRow.name } : null,
      due,
      zones: [...new Set(picked.map((s) => s.zone).filter(Boolean))],
      // Every cluster in the basket, so the preview can name them rather
      // than say "1 cluster" when three were chosen.
      baskets: req.clusterRows || [],
      cluster: (req.clusterRows || [])[0] || null,
      // How the picked practices fall across clusters, so the preview can say
      // "one patch" rather than only "one county".
      clusters: Object.entries(picked.reduce((acc, s) => {
        const k = s.cluster_id || 0;
        acc[k] = (acc[k] || 0) + 1;
        return acc;
      }, {})).map(([id, n]) => ({ id: Number(id) || null, n })),
      sites: picked.map((s) => ({
        id: s.id, name: s.name, city: s.city, zone: s.zone, score: s.score,
      })),
    };
    if (preview) return res.json({ ...body, preview: true, assigned: 0 });

    const ids = picked.map((s) => s.id);
    if (!ids.length) return res.status(400).json({ error: 'Nothing matches that.' });
    const r = await db.query(
      `UPDATE sites SET assigned_to = $2, assigned_by = $3, assigned_at = now(),
                        assign_note = $4, assign_due = $5
         WHERE id = ANY($1::int[]) AND active AND NOT do_not_call`,
      [ids, userId, req.user.id, text(b.note, 300), due]
    );
    await notify.callsAssigned({
      userId,
      actorId: req.user.id,
      count: r.rowCount,
      due,
      note: text(b.note, 300),
    });
    return res.json({ ...body, preview: false, assigned: r.rowCount });
  }));

router.get('/calls/leads', requireAuth, requirePermission('calls:read:all'), wrap(async (req, res) => {
  const state = req.query.state ? String(req.query.state) : 'lead';
  if (!LEAD_STATES.includes(state)) return res.status(400).json({ error: 'No such prospect state.' });
  const rows = await db.many(
    `SELECT s.id, s.name, s.city, s.zone_id, z.name AS zone, s.tier, s.lead, s.lead_at,
            s.lead_note, s.referral_contact, s.best_window, s.visit_policy,
            u.name AS lead_by_name,
            lv.checked_in_at AS last_visit_at,
            np.plan_date AS planned_date, np.rep_name AS planned_rep,
            -- what, if anything, a manager has already decided about it
            la.action AS lead_action, la.who AS lead_action_who
       FROM sites s
       LEFT JOIN LATERAL (
         SELECT la2.action, au.name AS who
           FROM lead_actions la2
           LEFT JOIN users au ON au.id = la2.assigned_to
          WHERE la2.site_id = s.id AND la2.closed_at IS NULL
          ORDER BY la2.created_at DESC LIMIT 1
       ) la ON TRUE
       LEFT JOIN zones z ON z.id = s.zone_id
       LEFT JOIN users u ON u.id = s.lead_by
       LEFT JOIN LATERAL (
         SELECT v.checked_in_at FROM visits v
          WHERE v.site_id = s.id AND v.status = 'complete'
          ORDER BY v.checked_in_at DESC LIMIT 1) lv ON TRUE
       -- Whether somebody is already going. Without this the list says
       -- "put these on a route next" to a manager who put one on a route
       -- yesterday, and the only way to tell was to remember.
       LEFT JOIN LATERAL (
         SELECT p.plan_date, ru.name AS rep_name
           FROM plan_stops ps
           JOIN day_plans p ON p.id = ps.plan_id
           JOIN users ru ON ru.id = p.user_id
          WHERE ps.site_id = s.id
            AND p.plan_date >= (now() AT TIME ZONE $2)::date
            AND ps.status = 'pending'
          ORDER BY p.plan_date LIMIT 1) np ON TRUE
      WHERE s.active AND s.lead = $1
      ORDER BY s.lead_at DESC NULLS LAST`,
    [state, businessTz()]
  );
  res.json(rows);
}));

// A manager can correct a lead a caller set, or mark one themselves after a
// visit. Narrow on purpose: this endpoint changes nothing else about a site.
router.patch('/sites/:id/lead', requireAuth, requirePermission('calls:assign'), wrap(async (req, res) => {
  const lead = String((req.body || {}).lead || '');
  if (!LEAD_STATES.includes(lead)) return res.status(400).json({ error: 'No such prospect state.' });
  const { rowCount } = await db.query(
    `UPDATE sites SET lead = $2, lead_at = now(), lead_by = $3,
                      lead_note = COALESCE($4, lead_note), updated_at = now()
       WHERE id = $1 AND active`,
    [Number(req.params.id), lead, req.user.id, text((req.body || {}).note, 300)]
  );
  if (!rowCount) return res.status(404).json({ error: 'No such site.' });
  res.json({ ok: true, lead });
}));

// --------------------------------------------------------------- history ----

const CALL_SELECT = `
  SELECT c.id, c.site_id, c.called_at, c.outcome, c.spoke_with, c.contact_role,
         c.note, c.next_action, c.callback_on, c.callback_at, c.appointment_at, c.minutes,
         u.name AS caller, s.name AS site_name, s.city
    FROM calls c
    LEFT JOIN users u ON u.id = c.user_id
    JOIN sites s ON s.id = c.site_id
`;

router.get('/sites/:id/calls', requireAuth, requirePermission('sites:read'), wrap(async (req, res) => {
  res.json(await db.many(
    `${CALL_SELECT} WHERE c.site_id = $1 ORDER BY c.called_at DESC LIMIT 50`,
    [Number(req.params.id)]
  ));
}));

// Undo. A no-answer is logged in one tap, which is the whole point of the
// screen — and one tap is also how you log the wrong thing. This takes the row
// back out within a short window, so a mis-tap costs nothing.
//
// Only your own call, only recently, and only a call that recorded nothing
// about the practice: once intel has been written and dated, unpicking it is
// guesswork, and the honest answer there is to correct it rather than pretend
// the call never happened.
const UNDO_MINUTES = 15;

router.delete('/calls/:id', requireAuth, requirePermission('calls:write'), wrap(async (req, res) => {
  const id = Number(req.params.id);
  const call = await db.one(
    `SELECT c.id, c.user_id, c.outcome, c.site_id,
            (c.called_at > now() - ($2 || ' minutes')::interval) AS recent
       FROM calls c WHERE c.id = $1`,
    [id, String(UNDO_MINUTES)]
  );
  if (!call) return res.status(404).json({ error: 'No such call.' });
  if (call.user_id !== req.user.id) {
    return res.status(403).json({ error: 'You can only undo your own calls.' });
  }
  if (!call.recent) {
    return res.status(409).json({
      error: `That call is more than ${UNDO_MINUTES} minutes old. Log a new one instead.`,
    });
  }
  await db.tx(async (client) => {
    await client.query('DELETE FROM calls WHERE id = $1', [id]);
    // "Asked not to be called" is set by the outcome rather than by a human
    // ticking a box, so undoing that outcome has to lift it again — but only
    // if no earlier call also asked for it.
    if (call.outcome === 'refused') {
      const { rows } = await client.query(
        `SELECT 1 FROM calls WHERE site_id = $1 AND outcome = 'refused' LIMIT 1`,
        [call.site_id]
      );
      if (!rows.length) {
        await client.query('UPDATE sites SET do_not_call = FALSE WHERE id = $1', [call.site_id]);
      }
    }
    // Same reasoning for the never-answers flag: it was raised by the call,
    // so taking the call back has to take it with it. Unflagged rather than
    // cleared — the two earlier unanswered calls are real and still count, so
    // the next one puts it back where it was. Clearing is a decision; this is
    // a mis-tap.
    if (cq.UNANSWERED.has(call.outcome)) {
      const cfg = await callingConfig();
      const left = await discovery.outcomesSinceClear(client, call.site_id, cfg.no_answer_limit);
      if (!cq.overNoAnswerLimit(left, cfg.no_answer_limit)) {
        await discovery.unflag(client, call.site_id);
      }
    }
  });
  res.json({ ok: true, site_id: call.site_id });
}));

router.get('/calls/recent', requireAuth, requirePermission('calls:read:all'), wrap(async (req, res) => {
  const days = Math.max(1, Math.min(120, Number(req.query.days) || 14));
  const mine = String(req.query.mine || '') === '1';
  const params = [days];
  let where = `WHERE c.called_at > now() - ($1 || ' days')::interval`;
  if (mine) { params.push(req.user.id); where += ` AND c.user_id = $2`; }
  res.json(await db.many(
    `${CALL_SELECT} ${where} ORDER BY c.called_at DESC LIMIT 300`, params
  ));
}));

router.get('/calls/stats', requireAuth, requirePermission('calls:read:all'), wrap(async (req, res) => {
  const today = todayIn();
  const row = await db.one(
    `SELECT
       count(*) FILTER (WHERE c.user_id = $2
         AND (c.called_at AT TIME ZONE $3)::date = $1::date)::int          AS mine_today,
       count(*) FILTER (WHERE c.user_id = $2
         AND (c.called_at AT TIME ZONE $3)::date = $1::date
         AND c.outcome = 'reached')::int                                   AS mine_reached_today,
       count(*) FILTER (WHERE (c.called_at AT TIME ZONE $3)::date = $1::date)::int AS all_today,
       count(*) FILTER (WHERE c.called_at > now() - interval '7 days')::int AS all_week
     FROM calls c`,
    [today, req.user.id, zone.get()]
  );
  const intel = await db.one(
    `SELECT count(*)::int AS sites,
            count(*) FILTER (WHERE intel_verified_at IS NOT NULL)::int AS confirmed,
            count(*) FILTER (WHERE referral_contact IS NOT NULL)::int   AS with_contact,
            count(*) FILTER (WHERE best_window IS NOT NULL)::int        AS with_window,
            count(*) FILTER (WHERE visit_policy <> 'unknown')::int      AS with_policy,
            count(*) FILTER (WHERE name_verified)::int                  AS names_confirmed,
            count(*) FILTER (WHERE do_not_call)::int                    AS do_not_call,
            count(*) FILTER (WHERE visit_policy = 'no_reps')::int       AS no_reps
       FROM sites WHERE active`
  );
  // Who is actually working the phone. A manager cannot call any more, so
  // this is how they see whether the queue is moving: a left join from users
  // so a caller who has not dialed today still appears, with a zero.
  // Dials, and only dials. A practice ringing us back is a call and a
  // conversation, but it is not work the caller went out and did, and
  // counting it here does two wrong things at once: it credits a dial nobody
  // made, and — because the reach rate is reached over dialled — it can push
  // a caller's reach rate past anything the dialling could have produced.
  // Inbound calls are counted separately, below, where they are the answer to
  // a different question: are the voicemails coming back?
  const byCaller = await db.many(
    `SELECT u.id, u.name, u.role,
            count(c.id) FILTER (WHERE (c.called_at AT TIME ZONE $1)::date = $2::date
              AND c.direction = 'out')::int                                     AS today,
            count(c.id) FILTER (WHERE (c.called_at AT TIME ZONE $1)::date = $2::date
              AND c.direction = 'out'
              AND c.outcome = 'reached')::int                                   AS reached_today,
            count(c.id) FILTER (WHERE c.called_at > now() - interval '7 days'
              AND c.direction = 'out')::int                                     AS week,
            count(c.id) FILTER (WHERE c.called_at > now() - interval '7 days'
              AND c.direction = 'out'
              AND c.outcome = 'reached')::int                                   AS reached_week,
            count(c.id) FILTER (WHERE c.called_at > now() - interval '30 days'
              AND c.direction = 'out')::int                                     AS month,
            count(c.id) FILTER (WHERE c.called_at > now() - interval '30 days'
              AND c.direction = 'out'
              AND c.outcome IN ('reached','gatekeeper'))::int                   AS answered_month,
            count(c.id) FILTER (WHERE (c.called_at AT TIME ZONE $1)::date = $2::date
              AND c.direction = 'in')::int                                      AS calls_in_today,
            count(c.id) FILTER (WHERE c.called_at > now() - interval '7 days'
              AND c.direction = 'in')::int                                       AS calls_in_week,
            -- time on the phone, where it was recorded; a blank is a blank
            -- rather than a zero, because most calls never get a duration
            coalesce(sum(c.minutes) FILTER (WHERE c.called_at > now() - interval '7 days'), 0)::int
              AS minutes_week,
            count(c.id) FILTER (WHERE c.appointment_at IS NOT NULL
              AND c.called_at > now() - interval '30 days')::int                AS booked_month,
            max(c.called_at)                                                    AS last_call
       FROM users u
       LEFT JOIN calls c ON c.user_id = u.id
      WHERE u.active AND (u.role = 'caller' OR c.id IS NOT NULL)
      GROUP BY u.id, u.name, u.role
      ORDER BY today DESC, week DESC, u.name`,
    [zone.get(), today]
  );
  // ---- what the phones actually produced ---------------------------------
  //
  // Everything above this point is activity: dials, people, percentages of a
  // file filled in. A manager can watch all of it go up while nothing useful
  // comes out the other end. These are the outputs — a time in the diary, a
  // practice worth driving to, a name to ask for at the desk — and they are
  // the numbers worth judging a week by.
  const produced = await db.one(
    `SELECT
       (SELECT count(*)::int FROM calls
         WHERE appointment_at IS NOT NULL AND appointment_at > now())        AS appointments_ahead,
       (SELECT count(*)::int FROM calls
         WHERE appointment_at IS NOT NULL
           AND called_at > now() - interval '30 days')                       AS appointments_booked_30d,
       (SELECT count(*)::int FROM sites
         WHERE active AND lead = 'lead')                                     AS leads_open,
       (SELECT count(*)::int FROM sites
         WHERE active AND lead = 'lead' AND lead_at > now() - interval '30 days')
                                                                             AS leads_30d,
       (SELECT count(*)::int FROM sites
         WHERE active AND referral_contact IS NOT NULL
           AND intel_verified_at > now() - interval '30 days')               AS contacts_30d,
       -- Due, not merely dated today. A call back booked for after lunch is
       -- not yet owed at eleven, and counting it there tells the manager the
       -- caller is behind on something they are not behind on.
       (SELECT count(*)::int FROM calls
         WHERE callback_on IS NOT NULL AND callback_on <= current_date
           AND (callback_at IS NULL OR callback_at <= now())
           AND NOT EXISTS (SELECT 1 FROM calls later
                            WHERE later.site_id = calls.site_id
                              AND later.called_at > calls.called_at))        AS callbacks_due,
       -- Do voicemails come back?
       --
       -- The only question worth asking about leaving messages, and until
       -- inbound calls could be recorded there was no way to ask it. Ninety
       -- messages and two callbacks says stop leaving them and find another
       -- way in; ninety and twenty says keep going. Counted over 60 days,
       -- and only messages old enough to have been returned — one left this
       -- morning is not a failure yet.
       (SELECT count(*)::int FROM calls vm
         WHERE vm.direction = 'out' AND vm.outcome = 'voicemail'
           AND vm.called_at BETWEEN now() - interval '60 days'
                                AND now() - interval '3 days')               AS messages_left,
       (SELECT count(*)::int FROM calls vm
         WHERE vm.direction = 'out' AND vm.outcome = 'voicemail'
           AND vm.called_at BETWEEN now() - interval '60 days'
                                AND now() - interval '3 days'
           AND EXISTS (SELECT 1 FROM calls back
                        WHERE back.answers_call_id = vm.id))                 AS messages_returned`
  );

  // Where the dials go. The single most useful line on this screen: a connect
  // rate that falls off a cliff is a bad phone list, not a bad caller, and the
  // two have completely different fixes.
  const mixRows = await db.many(
    `SELECT outcome, count(*)::int AS n
       FROM calls WHERE called_at > now() - interval '30 days'
      GROUP BY outcome ORDER BY n DESC`
  );
  const mixTotal = mixRows.reduce((t, r) => t + r.n, 0);
  const mix = mixRows.map((r) => ({
    outcome: r.outcome,
    label: cq.OUTCOMES[r.outcome] || r.outcome,
    n: r.n,
    pct: mixTotal ? Math.round((r.n / mixTotal) * 100) : 0,
  }));

  // Practices that keep swallowing calls. Three attempts and nobody has ever
  // answered is not a practice to dial a fourth time — it is one to look up a
  // better number for, or to send somebody to the door.
  //
  // Two kinds of row, deliberately in one list, because they are one problem:
  //
  //   flagged      three unanswered in a row, so the queue has already stopped
  //                offering it. These are decisions waiting, and they have a
  //                button.
  //   not flagged  plenty of attempts and nothing to show, but never three in
  //                a row — or flagged once and cleared. Worth a look, nothing
  //                is blocked. Every practice that was resisting before the
  //                flag existed is in here, since nothing was backfilled.
  //
  // Flagged first: those are the ones where somebody is waiting on the manager.
  const resisting = await db.many(
    `SELECT s.id, s.name, s.city, s.phone,
            s.discovery_flagged_at AS flagged_at, s.discovery_flag_tries AS tries,
            count(c.id)::int AS attempts, max(c.called_at) AS last_try
       FROM sites s JOIN calls c ON c.site_id = s.id
      WHERE s.active AND NOT s.do_not_call
        AND (s.discovery_flagged_at IS NOT NULL OR s.intel_verified_at IS NULL)
      GROUP BY s.id, s.name, s.city, s.phone, s.discovery_flagged_at, s.discovery_flag_tries
     HAVING count(c.id) >= 3 OR s.discovery_flagged_at IS NOT NULL
      ORDER BY (s.discovery_flagged_at IS NOT NULL) DESC, attempts DESC, last_try DESC
      LIMIT 20`
  );

  // A wrong number takes a practice out of the queue silently — there is
  // nothing to dial — so without this they simply disappear and nobody
  // notices for a quarter.
  const badNumbers = await db.many(
    `SELECT DISTINCT ON (s.id) s.id, s.name, s.city, s.phone, c.called_at
       FROM sites s JOIN calls c ON c.site_id = s.id
      WHERE s.active AND c.outcome = 'wrong_number'
        AND NOT EXISTS (SELECT 1 FROM calls ok
                         WHERE ok.site_id = s.id AND ok.called_at > c.called_at
                           AND ok.outcome <> 'wrong_number')
      ORDER BY s.id, c.called_at DESC LIMIT 12`
  );

  // The practices too big to ring your way into.
  //
  // Thirteen of the 239 sites hold 187 of the 558 prescribers. Nobody reaches
  // twenty-nine hospital physicians by ringing the switchboard twenty-nine
  // times and asking for each one by name: the job at those places is to find
  // the single person infusion referrals go through for the whole building.
  // Until somebody has, every call there is a call that cannot work, and the
  // only way to see that was to open the practices one at a time.
  //
  // Ordered by what is at stake — prescribers on the lines we are chasing
  // first — so the list reads as what to do next rather than an inventory.
  // "On our lines" has to mean the lines we are chasing, and n_ig is the count
  // of IG prescribers — the one line that happened to have data first. A
  // practice with nine asthma prescribers and no IG one sorted to the bottom
  // of this list and had its chip hidden altogether, which is the opposite of
  // the truth. Summed from therapy_mix, skipping any line set to no priority,
  // so the number and the order mean what the screen says they mean.
  const cfg = await scoringConfig();
  const chased = await db.many(
    `SELECT s.id, s.name, s.city, s.n_providers, s.therapy_mix,
            s.referral_contact,
            (SELECT count(*)::int FROM calls c WHERE c.site_id = s.id) AS calls
       FROM sites s
      WHERE s.active AND NOT s.do_not_call AND s.visit_policy <> 'no_reps'
        AND s.n_providers >= 8
        AND NOT EXISTS (SELECT 1 FROM site_contacts sc
                         WHERE sc.site_id = s.id AND sc.routes_referrals)`
  );
  const noRouter = chased
    .map((s) => {
      const { therapy_mix: mix, ...rest } = s;
      return { ...rest, n_chased: scoring.therapyProfile({ therapy_mix: mix },
        cfg.therapy_weights).providers };
    })
    .sort((a, b) => (b.n_chased - a.n_chased)
      || (b.n_providers - a.n_providers)
      || String(a.name).localeCompare(String(b.name)))
    .slice(0, 20);

  // Work a manager handed out that has not come back. Overdue is the half
  // that matters: assigned and forgotten is the failure mode of every
  // assignment feature ever built.
  //
  // Not called since it was handed over is the whole test. A caller keeps the
  // practices they were given, so counting everything assigned to them would
  // report the size of their territory and call it a backlog.
  const assigned = await db.many(
    `SELECT u.id, u.name,
            count(s.id)::int AS list_size,
            count(s.id) FILTER (
              WHERE NOT EXISTS (SELECT 1 FROM calls c
                                 WHERE c.site_id = s.id
                                   AND c.called_at >= s.assigned_at))::int AS outstanding,
            count(s.id) FILTER (WHERE s.assign_due < current_date)::int AS overdue,
            min(s.assign_due) AS soonest_due
       FROM users u JOIN sites s ON s.assigned_to = u.id
      WHERE s.active
      GROUP BY u.id, u.name ORDER BY overdue DESC, outstanding DESC`
  );

  res.json({
    today,
    ...row,
    coverage: intel,
    by_caller: byCaller,
    produced,
    mix,
    mix_total: mixTotal,
    resisting,
    bad_numbers: badNumbers,
    no_router: noRouter,
    assigned,
  });
}));

// Booked, but no rep has been sent yet. The manager pins these when building
// the week — the caller cannot assign work to a rep.
router.get('/calls/appointments', requireAuth, requirePermission('calls:read:all'), wrap(async (req, res) => {
  res.json(await db.many(
    `${CALL_SELECT}
      WHERE c.appointment_at IS NOT NULL AND c.appointment_at > now() - interval '1 day'
      ORDER BY c.appointment_at`
  ));
}));

module.exports = router;
