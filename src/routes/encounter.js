// The encounter lifecycle: driving there, arriving, the conversation, the write-up.
//
//   POST /api/position            every ~30s while the app is open and tracking
//   POST /api/stops/:id/en-route  "I'm heading here next"
//   POST /api/stops/:id/arrive    geofence fired, or the rep said they're here
//   POST /api/encounters          begin — opens a visit, starts the clock
//   GET  /api/encounters/current  what the rep is in the middle of
//   POST /api/encounters/:id/end  end — debrief, duration, done
//   POST /api/encounters/:id/abandon
//   GET  /api/talk-track          the discussion template
//   PUT  /api/talk-track          manager edits it
//
// Everything that matters is computed server-side: the distance at arrival, the
// duration of the encounter. The client reports where it is; it does not get to
// assert how close it was or how long it stayed.

const express = require('express');
const { words: W } = require('../terms');
const zone = require('../zone');
const db = require('../db');
const auth = require('../auth');
const events = require('../events');
const { closeIfDone } = require('../planned');
const { guardIds } = require('../params');
const scoring = require('../scoring');
const { isPreciseGeo } = require('../geocode');
const discovery = require('../discovery');
const stance = require('../stance');
const stages = require('../stages');
const stagestore = require('../stagestore');
const cheats = require('../cheatsheets');
const lines = require('../lines');
const terms = require('../terms');
const debriefwords = require('../debriefwords');
const nophi = require('../nophi');
const notify = require('../notify');
const { todayIn } = require('../clock');

const router = express.Router();

// Finish what you started.
//
// A rep's role changed mid-visit — promoted to manager, or moved to the phones
// — and the encounter they were standing inside became unfinishable: they
// could not end it and could not abandon it. The only way out was a manager
// abandoning it for them, which threw away the debrief they had already
// typed. An encounter in progress belongs to the person inside it until it is
// ended or abandoned, whatever happened to their job title in the meantime.
//
// Deliberately narrow: it opens nothing except the visit this person already
// has running, and only while it is running.
function canWriteVisits(permission) {
  return async (req, res, next) => {
    if (auth.can(req.user.role, permission)) return next();
    try {
      const id = Number(req.params.id);
      const live = await db.one(
        `SELECT id FROM visits
          WHERE user_id = $1 AND status = 'in_progress'
            AND ($2::int IS NULL OR id = $2)`,
        [req.user.id, Number.isInteger(id) && id > 0 ? id : null]
      );
      if (live) return next();
    } catch (e) { /* fall through to the ordinary refusal */ }
    return res.status(403).json({
      error: 'Your role cannot do that.',
    });
  };
}
guardIds(router);   // a bad id is a 400, not a 500
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const { requireAuth, requirePermission } = auth;

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

async function arrivalCfg() {
  return db.getSetting('arrival', {
    radius_meters: 150,
    auto_detect_geo_sources: ['geocoded', 'rep_confirmed', 'manual'],
    ping_seconds: 30,
  });
}

// Load a stop the caller is allowed to touch.
async function ownStop(req, stopId) {
  const stop = await db.one(
    `SELECT ps.*, p.user_id, p.plan_date, p.id AS plan_id,
            s.name AS site_name, s.addr, s.city, s.zip,
            s.lat AS site_lat, s.lng AS site_lng, s.geo_source
     FROM plan_stops ps
     JOIN day_plans p ON p.id = ps.plan_id
     JOIN sites s ON s.id = ps.site_id
     WHERE ps.id = $1`,
    [stopId]
  );
  if (!stop) return { error: { status: 404, message: 'No such stop.' } };
  if (stop.user_id !== req.user.id && !auth.can(req.user.role, 'plan:write')) {
    return { error: { status: 403, message: 'That is not your route.' } };
  }
  return { stop };
}

// Statuses that mean work on this stop has already begun. Begun work can
// always be finished, whatever the date says.
const UNDER_WAY = new Set(['en_route', 'arrived', 'in_encounter']);

/**
 * Whether this stop can be started today.
 *
 * A day plan was workable for ever. A rep could open last Wednesday's route on
 * Monday and walk it — set out, arrive, run the encounter — and the visit
 * logged with Monday's timestamp against Wednesday's plan. A day that went
 * badly could be tidied up afterwards into a day that looks like it went
 * fine, and the four stops that never happened would read as four stops that
 * did.
 *
 * The visits themselves are the record, and a visit made today is a visit
 * made today. What is wrong is the plan: Wednesday's route is a statement
 * about Wednesday, and it is finished whether or not it was completed. The
 * practices are not lost by this — an unvisited stop never updates the site's
 * last-visit date, so the site stays due and the builder, which only looks at
 * stops from today onwards, is free to put it on a new route tomorrow.
 *
 * A stop already under way is exempt, so a rep who walks into a practice at
 * ten to midnight can still finish the encounter and write the debrief. Only
 * *starting* is refused.
 */
function tooLateFor(stop) {
  if (UNDER_WAY.has(stop.status)) return null;
  const day = asDay(stop.plan_date);
  if (!day || day >= todayIn()) return null;
  return {
    status: 409,
    // `error` is the key every screen reads a failure out of; the extra two
    // are for anything that wants to say something more specific than the
    // sentence.
    error: `That stop is on the route for ${day}, which has finished.`
      + ` The ${W().office} is still due, so it can go on a new route — build one for today.`,
    stale_plan: true,
    plan_date: day,
  };
}

/** A DATE column back from pg, as a plain YYYY-MM-DD. */
const asDay = (v) => {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  return new Date(v).toISOString().slice(0, 10);
};

// ------------------------------------------------------------- position ----

// Where the rep is now, and how far from the stop they're heading to. Stored as
// a single upserted row per user: the manager can see where someone is, but no
// permanent movement history is kept.
router.post('/position', requireAuth, requirePermission('visits:write'), wrap(async (req, res) => {
  const b = req.body || {};
  const lat = num(b.lat), lng = num(b.lng);
  if (lat === null || lng === null) {
    return res.status(400).json({ error: 'Need lat and lng.' });
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ error: 'Those coordinates are not on Earth.' });
  }

  let headingTo = b.heading_to ? Number(b.heading_to) : null;
  let etaMinutes = null, distanceMi = null, meters = null, withinFence = false, precise = false;

  if (headingTo) {
    const site = await db.one(
      'SELECT id, lat, lng, geo_source FROM sites WHERE id = $1 AND active', [headingTo]
    );
    if (!site) { headingTo = null; }
    else if (site.lat != null && site.lng != null) {
      distanceMi = scoring.roadMiles({ lat, lng }, site);
      etaMinutes = scoring.driveMinutes({ lat, lng }, site);
      meters = scoring.miles({ lat, lng }, site) * 1609.34;
      const cfg = await arrivalCfg();
      precise = (cfg.auto_detect_geo_sources || []).includes(site.geo_source);
      withinFence = precise && meters <= Number(cfg.radius_meters || 150);
    }
  }

  await db.query(
    `INSERT INTO rep_positions (user_id, lat, lng, accuracy_m, heading_to, eta_minutes, distance_mi, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, now())
     ON CONFLICT (user_id) DO UPDATE SET
       lat = EXCLUDED.lat, lng = EXCLUDED.lng, accuracy_m = EXCLUDED.accuracy_m,
       heading_to = EXCLUDED.heading_to, eta_minutes = EXCLUDED.eta_minutes,
       distance_mi = EXCLUDED.distance_mi, updated_at = now()`,
    [req.user.id, lat, lng, num(b.accuracy_m), headingTo, etaMinutes, distanceMi]
  );

  // Breadcrumb, but only while there is an open route for today and only when
  // the rep has actually moved. A parked phone would otherwise write a ping
  // every heartbeat and the trail would be a pile of dots on one spot.
  const trail = await db.getSetting('trail', { enabled: true, min_meters_between_pings: 60 });
  if (trail.enabled) {
    const plan = await db.one(
      `SELECT id FROM day_plans WHERE user_id = $1 AND plan_date = $2`,
      [req.user.id, todayIn()]
    );
    if (plan) {
      // Where the day started, taken once from the first position the phone
      // reports for it.
      //
      // Only while nothing has been visited yet: a position arriving after
      // the first stop is the rep somewhere in the middle of their day, and
      // recording that as the start would be worse than having no start.
      // Only when it is not already set, so a correction somebody typed is
      // not overwritten by the next heartbeat.
      await db.query(
        `UPDATE day_plans p
            SET start_lat = $2, start_lng = $3, start_at = now(), start_source = 'phone'
          WHERE p.id = $1
            AND p.start_lat IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM plan_stops ps
               WHERE ps.plan_id = p.id AND ps.status <> 'pending')`,
        [plan.id, lat, lng]
      );

      const last = await db.one(
        `SELECT lat, lng FROM route_pings WHERE user_id = $1 ORDER BY at DESC LIMIT 1`,
        [req.user.id]
      );
      const minMoved = Number(trail.min_meters_between_pings || 60);
      const moved = !last ||
        scoring.miles({ lat, lng }, { lat: last.lat, lng: last.lng }) * 1609.34 >= minMoved;
      if (moved) {
        const stop = headingTo ? await db.one(
          `SELECT id FROM plan_stops WHERE plan_id = $1 AND site_id = $2`, [plan.id, headingTo]
        ) : null;
        await db.query(
          `INSERT INTO route_pings (user_id, plan_id, stop_id, lat, lng, accuracy_m)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [req.user.id, plan.id, stop ? stop.id : null, lat, lng, num(b.accuracy_m)]
        );
      }
    }
  }

  res.json({
    eta_minutes: etaMinutes,
    distance_mi: distanceMi,
    meters_from_site: meters,
    within_fence: withinFence,
    // tells the client whether to trust the geofence at all for this site
    precise_location: precise,
  });
}));

// ----------------------------------------------------------- stop state ----

router.post('/stops/:id/en-route', requireAuth, requirePermission('visits:write'),
  wrap(async (req, res) => {
    const { stop, error } = await ownStop(req, Number(req.params.id));
    if (error) return res.status(error.status).json({ error: error.message });
    if (stop.status === 'done') {
      return res.status(409).json({ error: 'That stop is already finished.' });
    }
    const stale = tooLateFor(stop);
    if (stale) return res.status(stale.status).json(stale);
    // only one stop can be the active destination
    await db.tx(async (client) => {
      await client.query(
        `UPDATE plan_stops SET status = 'pending', en_route_at = NULL
         WHERE plan_id = $1 AND status = 'en_route' AND id <> $2`,
        [stop.plan_id, stop.id]
      );
      await client.query(
        `UPDATE plan_stops SET status = 'en_route', en_route_at = now() WHERE id = $1`,
        [stop.id]
      );
    });
    res.json({ ok: true, stop_id: stop.id, status: 'en_route' });
  }));

// Arrival. The server decides the distance; the client only says where it is.
// A site still sitting on a ZIP centroid cannot be arrived at automatically —
// the centroid may be a mile from the door — so the rep confirms by hand, and
// that confirmation is also the best geocode available, so it is offered as the
// site's real coordinates.
router.post('/stops/:id/arrive', requireAuth, requirePermission('visits:write'),
  wrap(async (req, res) => {
    const { stop, error } = await ownStop(req, Number(req.params.id));
    if (error) return res.status(error.status).json({ error: error.message });
    if (stop.status === 'done') {
      return res.status(409).json({ error: 'That stop is already finished.' });
    }
    const stale = tooLateFor(stop);
    if (stale) return res.status(stale.status).json(stale);

    const b = req.body || {};
    const lat = num(b.lat), lng = num(b.lng);
    const cfg = await arrivalCfg();
    const radius = Number(cfg.radius_meters || 150);
    const precise = (cfg.auto_detect_geo_sources || []).includes(stop.geo_source);

    let meters = null;
    if (lat !== null && lng !== null && stop.site_lat != null && stop.site_lng != null) {
      meters = scoring.miles({ lat, lng }, { lat: stop.site_lat, lng: stop.site_lng }) * 1609.34;
    }

    // 'geofence' only when the site coordinate is trustworthy AND they're inside it
    const source = (precise && meters !== null && meters <= radius) ? 'geofence' : 'manual';

    await db.query(
      `UPDATE plan_stops SET status = 'arrived', arrived_at = now(),
              arrival_lat = $2, arrival_lng = $3, arrival_meters = $4, arrival_source = $5
       WHERE id = $1`,
      [stop.id, lat, lng, meters, source]
    );

    // A rep's position no longer moves the practice.
    //
    // It used to: a site still on its ZIP centroid got overwritten by an
    // accurate arrival fix and marked 'rep_confirmed', which outranks
    // everything and is never revisited. Guards were added — the fix had to
    // report accuracy under 100 m and land within 12 km of the centroid —
    // after one arrival moved a practice 22 km into the wrong town.
    //
    // The guards were the wrong answer to the right problem. A rep standing
    // outside a building is excellent evidence about where that building is
    // and no evidence at all about whether it is the right building. Several
    // of these practices are listed at a doctor's house, at a hospital that
    // has no such office in it, or at a suite leased to somebody else. Moving
    // the pin to where the rep stood makes a wrong address *look* right,
    // silently and permanently, and the next rep drives to the same wrong
    // place with a confident coordinate behind it.
    //
    // So the arrival is recorded, the distance with it, and the practice is
    // left where it was. If the address is wrong the rep says so — see
    // POST /api/sites/:id/address-flag — and a person looks at it.

    res.json({
      ok: true,
      stop_id: stop.id,
      status: 'arrived',
      arrival_source: source,
      meters_from_site: meters,
      radius_meters: radius,
    });
  }));

// --------------------------------------------------------- the encounter ----

// The 2.0 answers, and what each one means to the parts of the app written
// against the old form. In src/debriefform.js rather than here, because the
// points add-on has to predict the same derivation to tell a rep what a visit
// is about to earn before they save it — and two copies of that map would
// drift into the button promising points the ledger then does not pay.
const {
  MET_WHO, WENT, CALLER_INFO, NEXT_STEP,
  MET_TO_OUTCOME, MET_TO_ROLE, NEXT_TO_STANCE, WENT_LABEL,
  VISIT_TYPE, BOOKED_KIND, NO_MOVE_REASON,
} = require('../debriefform');

const DEBRIEF_QUESTIONS = [
  { key: 'how_it_went', label: 'How did it go?', type: 'choice',
    options: ['Well', 'Mixed', 'Poorly', 'Could not get in front of anyone'], required: true },
  { key: 'went_well', label: 'What went well?', type: 'text' },
  { key: 'went_poorly', label: 'What went poorly?', type: 'text' },
  { key: 'questions_asked', label: 'What questions did they ask?', type: 'text',
    hint: 'Word for word where you can. This becomes the answer sheet for the next visit.' },
  { key: 'unprepared_for', label: 'What did you feel unprepared for?', type: 'text',
    hint: 'Say it plainly — this is how the talk track gets fixed, not a mark against you.' },
  // Last, and the only one the rest of the app acts on. See src/stance.js.
  stance.QUESTION,
];

router.get('/debrief-questions', requireAuth, (req, res) => res.json(DEBRIEF_QUESTIONS));


// The talk track, cut to the practice in front of the rep.
//
// A section may carry a "therapy" code. Untagged sections are the general ones
// and always show; a tagged one appears only where that line is actually
// prescribed, with the lead line's section first. Walking into a GI practice
// with the IG script open is how a rep loses the room.
async function trackForSite(siteId) {
  const track = await db.getSetting('talk_track', []);
  if (!Array.isArray(track) || !siteId) return track;
  const site = await db.one('SELECT therapy_mix FROM sites WHERE id = $1', [siteId]);
  const mix = (site && site.therapy_mix) || {};
  const codes = Object.keys(mix).filter((c) => Number((mix[c] || {}).providers || 0) > 0);
  if (!codes.length) return track.filter((sec) => !sec || !sec.therapy);

  const weights = await db.getWeights();
  const lead = scoring.leadTherapy({ therapy_mix: mix }, weights);
  const wanted = new Set(codes);
  const kept = track.filter((sec) => sec && (!sec.therapy || wanted.has(sec.therapy)));
  // the line to open with comes first, then the general sections in order
  return kept.sort((a, b) => {
    const rank = (sec) => (lead && sec.therapy === lead.code ? 0 : sec.therapy ? 2 : 1);
    return rank(a) - rank(b);
  });
}

router.get('/talk-track', requireAuth, wrap(async (req, res) => {
  // ?site_id= gives the cut-down version the rep sees at that practice
  const siteId = /^\d+$/.test(String(req.query.site_id || '')) ? Number(req.query.site_id) : null;
  res.json(siteId ? await trackForSite(siteId) : await db.getSetting('talk_track', []));
}));

router.put('/talk-track', requireAuth, requirePermission('settings:write'), wrap(async (req, res) => {
  const body = req.body;
  if (!Array.isArray(body)) {
    return res.status(400).json({ error: 'The talk track must be a list of sections.' });
  }
  for (const section of body) {
    if (!section || typeof section.title !== 'string' || !Array.isArray(section.items)) {
      return res.status(400).json({ error: 'Each section needs a title and a list of items.' });
    }
  }
  const row = await db.one(
    `INSERT INTO settings (key, value, updated_at) VALUES ('talk_track', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
     RETURNING value`,
    [JSON.stringify(body)]
  );
  res.json(row.value);
}));

// ------------------------------------------------- what a caller says -------
//
// The talk track's sibling, for the phone. Same idea, different shape: a visit
// works through sections in order, where a call has one opening line, six
// possible questions of which a given practice still owes two or three, and a
// branch for each way the call can end. So it is an object rather than a list
// of sections, and the screen picks out the parts that apply.
//
// The default wording is in migrations/004_defaults.sql.

const CALL_TRACK_KEYS = ['opener', 'opener_note', 'asks', 'ask_note', 'close', 'branches', 'avoid'];

// ------------------------------------------------------- cheat sheets ---
//
// Eight of them, one per therapy line, written on the Data screen and read
// at the door. See src/cheatsheets.js for why an unfinished one is never
// shown to a rep.

router.get('/cheat-sheets', requireAuth, wrap(async (req, res) => {
  res.json({ sheets: await cheats.all(), required: cheats.REQUIRED });
}));

router.put('/cheat-sheets/:therapy', requireAuth, requirePermission('settings:write'),
  wrap(async (req, res) => {
    const therapy = String(req.params.therapy || '');
    if (!lines.find(therapy)) {
      return res.status(400).json({ error: `No such ${terms.words().product}.` });
    }
    const b = req.body || {};
    // Nothing about a patient on a card eight people read. The same check
    // the debrief runs, for the same reason.
    const hit = nophi.first(Object.keys(cheats.FIELD_LABEL).map((k) => b[k]));
    if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });

    const saved = await cheats.save(therapy, b, req.user.id);
    if (!saved) return res.status(400).json({ error: 'Nothing to save.' });
    res.json({ sheet: saved });
  }));

router.get('/call-track', requireAuth, wrap(async (req, res) => {
  res.json(await db.getSetting('call_track', {}));
}));

router.put('/call-track', requireAuth, requirePermission('settings:write'), wrap(async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'The call script must be an object.' });
  }
  if (typeof body.opener !== 'string' || !body.opener.trim()) {
    return res.status(400).json({ error: 'The script needs an opening line.' });
  }
  for (const part of ['asks', 'close', 'branches']) {
    if (body[part] && (typeof body[part] !== 'object' || Array.isArray(body[part]))) {
      return res.status(400).json({ error: `"${part}" has to be a set of named lines.` });
    }
  }
  if (body.avoid && !Array.isArray(body.avoid)) {
    return res.status(400).json({ error: '"avoid" has to be a list.' });
  }
  // Only the keys the screen reads, so a stray field cannot be stored and
  // then quietly relied on by nothing.
  const value = {};
  for (const k of CALL_TRACK_KEYS) if (body[k] !== undefined) value[k] = body[k];
  const row = await db.one(
    `INSERT INTO settings (key, value, updated_at) VALUES ('call_track', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
     RETURNING value`,
    [JSON.stringify(value)]
  );
  res.json(row.value);
}));

// Begin. Opens a visit in progress and starts the clock.
router.post('/encounters', requireAuth, requirePermission('visits:write'), wrap(async (req, res) => {
  const b = req.body || {};
  const stopId = b.stop_id ? Number(b.stop_id) : null;
  let siteId = b.site_id ? Number(b.site_id) : null;
  let stop = null;

  if (stopId) {
    const r = await ownStop(req, stopId);
    if (r.error) return res.status(r.error.status).json({ error: r.error.message });
    const stale = tooLateFor(r.stop);
    if (stale) return res.status(stale.status).json(stale);
    stop = r.stop;
    siteId = stop.site_id;
  }
  if (!siteId) return res.status(400).json({ error: 'Which site?' });

  const site = await db.one('SELECT id, name FROM sites WHERE id = $1 AND active', [siteId]);
  if (!site) return res.status(404).json({ error: 'No such site.' });

  const live = await db.one(
    `SELECT id, site_id FROM visits WHERE user_id = $1 AND status = 'in_progress'`,
    [req.user.id]
  );
  if (live) {
    return res.status(409).json({
      error: 'You already have an encounter running. End that one first.',
      encounter_id: live.id, site_id: live.site_id,
    });
  }

  const visit = await db.one(
    `INSERT INTO visits (site_id, user_id, plan_id, stop_id, status, started_at, checked_in_at,
                         lat, lng, meters_from_site)
     VALUES ($1,$2,$3,$4,'in_progress', now(), now(), $5,$6,$7)
     RETURNING *`,
    [siteId, req.user.id, stop ? stop.plan_id : null, stopId,
     stop ? stop.arrival_lat : num(b.lat),
     stop ? stop.arrival_lng : num(b.lng),
     stop ? stop.arrival_meters : null]
  );

  if (stopId) {
    await db.query(`UPDATE plan_stops SET status = 'in_encounter' WHERE id = $1`, [stopId]);
  }

  res.status(201).json({
    encounter: visit,
    site,
    talk_track: await trackForSite(siteId),
    questions: DEBRIEF_QUESTIONS,
  });
}));

router.get('/encounters/current', requireAuth, wrap(async (req, res) => {
  const v = await db.one(
    `SELECT v.*, s.name AS site_name, s.addr, s.city, s.zip, s.phone,
            s.therapy_mix, s.referral_contact,
            s.n_ig, s.n_providers, s.n_split, s.dom_category, s.top_orgs
     FROM visits v JOIN sites s ON s.id = v.site_id
     WHERE v.user_id = $1 AND v.status = 'in_progress'`,
    [req.user.id]
  );
  if (!v) return res.json({ encounter: null });
  res.json({
    encounter: v,
    elapsed_seconds: Math.max(0, Math.round((Date.now() - new Date(v.started_at).getTime()) / 1000)),
    // The talk track is still sent, and nothing on the rep's screen reads it
    // any more. It is a setting somebody wrote and Rule 1 says a removed
    // feature is hidden rather than deleted — so it stays here, where
    // turning the cheat sheets off again would find it.
    talk_track: await trackForSite(v.site_id),
    // What to say at this door: the sheets for the lines this practice
    // actually prescribes, lead line first.
    cheat_sheets: await cheats.forSite(v, await db.getWeights()),
    // Who to ask for, and what came up last time. Both are on the mockup's
    // "who to see" card and both were previously only on the practice
    // record, two taps away from the person standing at the desk.
    who_to_see: await whoToSee(v.site_id),
    questions: DEBRIEF_QUESTIONS,
  });
}));

/**
 * The card that answers "who do I ask for".
 *
 * The routing contact if a caller has established one, the providers in
 * today if anybody wrote their days down, and the one line from the last
 * visit that is worth carrying in: what we could not answer. That last one
 * closes the loop the debrief opens — a rep asked a question they could not
 * answer, somebody wrote a cheat sheet about it, and the next rep through
 * the door is told what came up.
 */
async function whoToSee(siteId) {
  const contact = await db.one(
    `SELECT name, role, phone FROM site_contacts
      WHERE site_id = $1 AND routes_referrals ORDER BY id LIMIT 1`, [siteId]);
  const last = await db.one(
    `SELECT unanswered, met_name, met_who, checked_in_at
       FROM visits
      WHERE site_id = $1 AND status = 'complete'
        AND COALESCE(unanswered, '') <> ''
      ORDER BY checked_in_at DESC LIMIT 1`, [siteId]);
  return {
    contact: contact || null,
    last_time: last ? last.unanswered : null,
    last_time_at: last ? last.checked_in_at : null,
  };
}

// End. Duration is computed from the stored start time, not sent by the client.
router.post('/encounters/:id/end', requireAuth, canWriteVisits('visits:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};

    const visit = await db.one(
      `SELECT * FROM visits WHERE id = $1 AND status = 'in_progress'`, [id]
    );
    if (!visit) {
      // Pressing Finish twice is one tap and a slow connection, not two
      // visits. The second one used to land as a 404 on a screen that had
      // already succeeded — or, worse, when the first was still in flight,
      // fire everything twice: two leads, two "expect a referral" notices to
      // intake, two cadence changes. So a second End on a visit this person
      // has already finished returns what the first one returned, and does
      // nothing else at all.
      const done = await db.one(
        `SELECT * FROM visits WHERE id = $1 AND status = 'complete'`, [id]
      );
      if (done && (done.user_id === req.user.id || auth.can(req.user.role, 'plan:write'))) {
        return res.json({
          visit: done,
          duration_seconds: done.duration_seconds,
          minutes: Math.round((done.duration_seconds || 0) / 60),
          practice_stance: (done.debrief || {}).practice_stance || null,
          lead: null,
          next_visit_due: done.next_visit_due || null,
          already_finished: true,
        });
      }
      return res.status(404).json({ error: 'No encounter in progress with that id.' });
    }
    if (visit.user_id !== req.user.id && !auth.can(req.user.role, 'plan:write')) {
      return res.status(403).json({ error: 'That is not your encounter.' });
    }

    // --- the 2.0 debrief ---------------------------------------------------
    //
    // One question where there were three. The old form asked for a stance,
    // who you spoke with, and how it went, and all three could disagree:
    // "never got in front of anyone" was answerable separately in each.
    // 2.0 asks who you got in front of and derives the rest.
    //
    // Both forms are accepted. A request carrying met_who is the new one and
    // is validated as such; anything else takes the old path untouched,
    // because the rep screen and a good deal of the suite still speak it and
    // breaking both at once to land a form is not worth it. Deriving the old
    // fields means points, revisit dates and the intake notice keep reading
    // what they already read instead of each growing a second path.
    const v2 = b.met_who !== undefined && b.met_who !== null && b.met_who !== '';
    if (v2) {
      if (!MET_WHO.includes(b.met_who)) {
        return res.status(400).json({ error: 'Who did you get in front of?' });
      }
      if (!WENT.includes(b.went)) {
        return res.status(400).json({ error: 'How did it go?' });
      }
      const given = (x) => x !== undefined && x !== null && x !== '';
      if (given(b.caller_info) && !CALLER_INFO.includes(b.caller_info)) {
        return res.status(400).json({ error: 'Was the caller\'s information right?' });
      }
      if (given(b.next_step) && !NEXT_STEP.includes(b.next_step)) {
        return res.status(400).json({ error: 'Pick what happens next.' });
      }
      // The stage answers. visit_type is the one that matters most: it is
      // the only field in the app that can say a booked meeting actually
      // happened, as opposed to being in a diary.
      if (given(b.visit_type) && !VISIT_TYPE.includes(b.visit_type)) {
        return res.status(400).json({ error: 'What kind of visit was it?' });
      }
      if (given(b.booked_kind) && !BOOKED_KIND.includes(b.booked_kind)) {
        return res.status(400).json({ error: 'Pick what you booked.' });
      }
      if (given(b.no_move_reason) && !NO_MOVE_REASON.includes(b.no_move_reason)) {
        return res.status(400).json({ error: 'Pick why it did not move.' });
      }
      // A booked next step with no date is a promise nothing can check, and
      // the stage machine watches that date to know when the thing was held.
      if (given(b.booked_kind) && !given(b.next_step_on)) {
        return res.status(400).json({ error: 'When is that booked for?' });
      }
      b.outcome = MET_TO_OUTCOME[b.met_who];
      b.debrief = {
        ...(b.debrief || {}),
        practice_stance: NEXT_TO_STANCE[b.next_step] || 'no_access',
        how_it_went: WENT_LABEL[b.went],
      };
      // The account's own questions, cleaned against the questions as they
      // stand now. Stored with the visit; nothing else acts on them.
      const extra = debriefwords.cleanAnswers(b.extra, await db.getSetting('debrief', {}));
      if (Object.keys(extra).length) b.debrief.extra = extra;
      if (b.met_name && !b.contact_name) b.contact_name = b.met_name;
      if (!b.contact_role) b.contact_role = MET_TO_ROLE[b.met_who];
    }

    const OUTCOMES = ['prescriber', 'coordinator', 'staff', 'materials', 'closed', 'declined'];
    if (!OUTCOMES.includes(b.outcome)) {
      return res.status(400).json({ error: 'Pick who you ended up speaking with.' });
    }

    // Nothing about a patient, in the note or in any debrief answer. Checked
    // before anything is written, so a rep who pasted something out of a fax
    // gets their own words back to fix rather than losing the lot.
    {
      const hit = nophi.first([b.note, b.next_action, b.contact_name,
        // The 2.0 free-text answers are free text like any other: a rep
        // writing "Mrs Dalloway's IVIG is due Tuesday" under what they
        // could not answer is the same problem as writing it in the note.
        b.met_name, b.caller_info_note, b.unanswered])
        || nophi.inObject(b.debrief);
      if (hit) return res.status(400).json({ error: hit.message, no_patient_details: true });
    }

    const debrief = {};
    for (const q of DEBRIEF_QUESTIONS) {
      const v = b.debrief ? b.debrief[q.key] : undefined;
      if (q.required && (v === undefined || v === null || String(v).trim() === '')) {
        return res.status(400).json({ error: `"${q.label}" is needed before you can finish.` });
      }
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        debrief[q.key] = typeof v === 'string' ? v.trim() : v;
      }
    }
    if (b.debrief && b.debrief.extra) debrief.extra = b.debrief.extra;

    // The one answer with consequences, so it is checked rather than stored
    // as whatever arrived. An unrecognised value would silently do nothing,
    // which is the worst of the three possible outcomes.
    if (!stance.valid(debrief.practice_stance)) {
      return res.status(400).json({
        error: `Pick where the ${W().office} stands: `
          + Object.keys(stance.STANCES).join(', ') + '.',
      });
    }
    const effects = stance.effectsOf(debrief.practice_stance, {
      today: todayIn(),
      due: b.next_visit_due || null,
      contact_name: b.contact_name || null,
    });

    const covered = Array.isArray(b.covered) ? b.covered.filter((x) => typeof x === 'string') : [];

    const done = await db.tx(async (client) => {
      // AND status = 'in_progress' is what makes a double tap safe. Checking
      // first and updating second leaves a window two requests can both pass
      // through — and they did: intake got two "expect a referral" notices
      // from one rep pressing Finish twice on a slow connection.
      const r = await client.query(
        `UPDATE visits SET
           status = 'complete', ended_at = now(),
           duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (now() - started_at))::int),
           outcome = $2, contact_name = $3, contact_role = $4,
           note = $5, next_action = $6, next_visit_due = $7,
           covered = $8, debrief = $9,
           -- The 2.0 answers in their own columns, so the screens that read
           -- them do not have to dig through a jsonb blob, and so a visit
           -- logged on the old form reads as null rather than as a guess.
           met_who = $10, met_name = $11, went = $12,
           caller_info = $13, caller_info_note = $14,
           unanswered = $15, next_step = $16,
           -- The stage answers. visit_type is what makes "engaged" knowable;
           -- booked_kind and next_step_on are the commitment, which is a
           -- different question from next_step and labelled as one.
           visit_type = $17, booked_kind = $18, next_step_on = $19,
           no_move_reason = $20
         WHERE id = $1 AND status = 'in_progress' RETURNING *`,
        [id, b.outcome, b.contact_name || null, b.contact_role || null,
         b.note || null, b.next_action || null, b.next_visit_due || effects.due || null,
         JSON.stringify(covered), JSON.stringify(debrief),
         v2 ? b.met_who : null,
         v2 ? (b.met_name || null) : null,
         v2 ? b.went : null,
         v2 ? (b.caller_info || null) : null,
         v2 ? (b.caller_info_note || null) : null,
         v2 ? (b.unanswered || null) : null,
         v2 ? (b.next_step || null) : null,
         v2 ? (b.visit_type || null) : null,
         v2 ? (b.booked_kind || null) : null,
         v2 ? (b.next_step_on || null) : null,
         v2 ? (b.no_move_reason || null) : null]
      );
      // Somebody else finished it half a second ago. Everything below this
      // line fires notices and changes the practice, and it must happen once.
      if (!r.rowCount) return null;
      // Somebody is about to send a referral, so the practice stops being a
      // name on a list. The note is the rep's own words about the visit —
      // never anything about a patient.
      if (effects.lead) {
        // Two facts, two columns, on purpose. lead is "worth visiting", which
        // a caller also sets from the phone. expects_referral_at is "they told
        // a rep at the door that they have a patient for us" — a promise with
        // somebody waiting on it, and the only one of the two the Stuck list
        // should ever describe that way.
        await client.query(
          `UPDATE sites SET lead = $2, lead_at = now(), lead_by = $3, lead_note = $4,
                            expects_referral_at = now(), expects_referral_by = $3,
                            updated_at = now()
             WHERE id = $1`,
          [visit.site_id, effects.lead, req.user.id,
            (b.next_action || b.note || '').slice(0, 300) || null]
        );
      }
      if (visit.stop_id) {
        await client.query(`UPDATE plan_stops SET status = 'done' WHERE id = $1`, [visit.stop_id]);
      }
      // A name is kept because the rep asked for it to be, or — where the
      // visit got no further than the desk — because it is the only thing
      // that visit produced and losing it would waste the trip.
      if ((b.save_contact || effects.keep_contact) && b.contact_name) {
        await client.query(
          `INSERT INTO site_contacts (site_id, name, role, created_by) VALUES ($1,$2,$3,$4)`,
          [visit.site_id, String(b.contact_name).trim(), b.contact_role || null, req.user.id]
        );
      }
      // Somebody went to the door, which is the way out of the never-answers
      // flag: the practice was taken off the calling list until it was
      // visited, and it has now been visited. Nobody has to remember to do
      // this, which is the point — a flag that needs clearing by hand is a
      // flag that stays up.
      //
      // An office that turned out to be closed does not count. Nobody was
      // spoken to, which is the same reason a closed visit does not reset the
      // visit clock anywhere else in the app.
      if (b.outcome !== 'closed') {
        await discovery.clear(client, visit.site_id, req.user.id);
      }
      // they have arrived and left; stop pointing the tracker at this site
      await client.query(
        `UPDATE rep_positions SET heading_to = NULL, eta_minutes = NULL, distance_mi = NULL
         WHERE user_id = $1 AND heading_to = $2`,
        [req.user.id, visit.site_id]
      );
      // How far the practice has got. Inside the transaction, because a visit
      // that saved and a stage that did not is a history with a hole in it.
      // The store recomputes from evidence rather than being told what to
      // set, so it cannot land somewhere the debrief does not support — and
      // the browser has already shown the rep this same answer, from the same
      // rules, before they pressed Save.
      const moved = await stagestore.apply(client, visit.site_id, {
        cause: 'debrief', visit_id: r.rows[0].id, user_id: req.user.id,
      });
      return { ...r.rows[0], stage_moved: moved };
    });

    if (!done) {
      // The other request won. Hand back what it produced rather than an
      // error about a visit that is, from the rep's point of view, finished.
      const already = await db.one('SELECT * FROM visits WHERE id = $1', [id]);
      return res.json({
        visit: already,
        duration_seconds: already ? already.duration_seconds : null,
        minutes: Math.round(((already && already.duration_seconds) || 0) / 60),
        practice_stance: ((already && already.debrief) || {}).practice_stance || null,
        lead: null,
        next_visit_due: (already && already.next_visit_due) || null,
        already_finished: true,
      });
    }

    // Said out loud, after the commit, for whoever is listening. Core does
    // not know or care who that is; see src/events.js. The row is passed as
    // it was written rather than re-derived, and nothing here runs an extra
    // query — a listener that wants the geofence setting or the practice's
    // tier can read them itself.
    events.emit('visit.completed', {
      visit_id: done.id,
      user_id: done.user_id,
      site_id: done.site_id,
      stop_id: done.stop_id,
      arrived_at: done.checked_in_at,
      started_at: done.started_at,
      ended_at: done.ended_at,
      duration_seconds: done.duration_seconds,
      meters_from_site: done.meters_from_site,
      outcome: done.outcome,
      debrief: done.debrief,
      contact_name: done.contact_name,
      contact_role: done.contact_role,
      // The 2.0 answer, structured. contact_role above is the same answer as
      // free text, which is all the old form had and all a listener could
      // read; where a rep tapped a button, the button is the better fact and
      // a listener should not have to recover it from a sentence.
      met_who: done.met_who,
    });

    // The stop this visit belonged to has just gone to done inside the
    // transaction above, so this is the moment a route can become finished.
    if (visit.stop_id) {
      const closed = await closeIfDone(db, done.plan_id || visit.plan_id);
      if (closed) events.emit('plan.closed', closed);
    }

    // Intake is the only team that can do anything with this, and they are
    // the one team nobody would think to tell: the referral arrives on a fax
    // or in a data feed days later with nothing to connect it to a visit.
    if (effects.tell_intake) {
      const site = await db.one('SELECT name FROM sites WHERE id = $1', [visit.site_id]);
      const people = await db.many(
        "SELECT id FROM users WHERE active AND role = 'intake'"
      );
      await notify.referralExpected({
        userIds: people.map((p) => p.id),
        actorId: req.user.id,
        repName: req.user.name,
        siteId: visit.site_id,
        siteName: site ? site.name : `${W().a_office}`,
      });
    }

    res.json({
      visit: done,
      duration_seconds: done.duration_seconds,
      minutes: Math.round((done.duration_seconds || 0) / 60),
      practice_stance: debrief.practice_stance,
      // what the answer did, so the rep's screen can say so rather than
      // leaving them to guess whether anything happened
      lead: effects.lead,
      next_visit_due: done.next_visit_due || null,
      // Where the practice got to, if anywhere. The rep was told this would
      // happen before they saved; saying it again afterwards is how they
      // know it actually did.
      stage: done.stage_moved
        ? { from: done.stage_moved.from, to: done.stage_moved.to,
          label: stages.label(done.stage_moved.to) }
        : null,
    });
  }));

// Walked away without a conversation — keeps the record honest rather than
// leaving a half-finished encounter running forever.
router.post('/encounters/:id/abandon', requireAuth, canWriteVisits('visits:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const visit = await db.one(
      `SELECT * FROM visits WHERE id = $1 AND status = 'in_progress'`, [id]
    );
    if (!visit) {
      // Pressing Finish twice is one tap and a slow connection, not two
      // visits. The second one used to land as a 404 on a screen that had
      // already succeeded — or, worse, when the first was still in flight,
      // fire everything twice: two leads, two "expect a referral" notices to
      // intake, two cadence changes. So a second End on a visit this person
      // has already finished returns what the first one returned, and does
      // nothing else at all.
      const done = await db.one(
        `SELECT * FROM visits WHERE id = $1 AND status = 'complete'`, [id]
      );
      if (done && (done.user_id === req.user.id || auth.can(req.user.role, 'plan:write'))) {
        return res.json({
          visit: done,
          duration_seconds: done.duration_seconds,
          minutes: Math.round((done.duration_seconds || 0) / 60),
          practice_stance: (done.debrief || {}).practice_stance || null,
          lead: null,
          next_visit_due: done.next_visit_due || null,
          already_finished: true,
        });
      }
      return res.status(404).json({ error: 'No encounter in progress with that id.' });
    }
    if (visit.user_id !== req.user.id && !auth.can(req.user.role, 'plan:write')) {
      return res.status(403).json({ error: 'That is not your encounter.' });
    }
    const reason = String((req.body && req.body.reason) || '').trim() || null;
    await db.tx(async (client) => {
      await client.query(
        `UPDATE visits SET status = 'abandoned', ended_at = now(),
                duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (now() - started_at))::int),
                note = $2
         WHERE id = $1`,
        [id, reason]
      );
      if (visit.stop_id) {
        await client.query(`UPDATE plan_stops SET status = 'arrived' WHERE id = $1`, [visit.stop_id]);
      }
    });
    res.json({ ok: true });
  }));

// --------------------------------------------------- manager visibility ----

router.get('/positions', requireAuth, requirePermission('visits:read:all'), wrap(async (req, res) => {
  const rows = await db.many(
    `SELECT rp.*, u.name AS rep_name, u.role,
            s.name AS heading_to_name, s.addr AS heading_to_addr, s.city AS heading_to_city,
            -- the destination's coordinates too, so the map can draw the leg
            s.lat AS heading_to_lat, s.lng AS heading_to_lng,
            EXTRACT(EPOCH FROM (now() - rp.updated_at))::int AS age_seconds,
            lv.id AS live_encounter_id, lv.site_id AS live_site_id,
            ls.name AS live_site_name,
            CASE WHEN lv.started_at IS NULL THEN NULL
                 ELSE EXTRACT(EPOCH FROM (now() - lv.started_at))::int END AS live_elapsed_seconds
     FROM rep_positions rp
     JOIN users u ON u.id = rp.user_id
     LEFT JOIN sites s ON s.id = rp.heading_to
     LEFT JOIN LATERAL (
       SELECT id, site_id, started_at FROM visits
       WHERE user_id = rp.user_id AND status = 'in_progress' LIMIT 1
     ) lv ON TRUE
     LEFT JOIN sites ls ON ls.id = lv.site_id
     -- Today's positions only. rep_positions holds one row per person,
     -- updated in place and never cleared, so a rep who was out last Tuesday
     -- still has a row with last Tuesday's coordinates. The manager's map
     -- read that as a live position and said "idle · 9946 min ago", which is
     -- a week, next to a pin in a car park nobody is standing in.
     WHERE u.active
       AND (rp.updated_at AT TIME ZONE $1)::date = $2::date
     ORDER BY rp.updated_at DESC`,
    [zone.get(), todayIn()]
  );
  res.json(rows);
}));

// The payoff for making the rep fill in a debrief: the answers add up to a
// training backlog and an objection list. If nobody ever reads this, stop
// asking for it.
router.get('/debriefs', requireAuth, requirePermission('visits:read:all'), wrap(async (req, res) => {
  const days = Math.max(1, Math.min(365, Number(req.query.days) || 90));
  const rows = await db.many(
    `SELECT v.id, v.checked_in_at, v.duration_seconds, v.outcome, v.debrief, v.covered,
            v.contact_name, v.contact_role, v.next_action, v.unanswered,
            s.id AS site_id, s.name AS site_name, s.dom_category,
            u.name AS rep
     FROM visits v JOIN sites s ON s.id = v.site_id JOIN users u ON u.id = v.user_id
     WHERE v.status = 'complete' AND v.debrief <> '{}'::jsonb
       AND v.checked_in_at > now() - ($1 || ' days')::interval
     ORDER BY v.checked_in_at DESC LIMIT 300`,
    [String(days)]
  );

  const totals = await db.one(
    `SELECT count(*)::int AS encounters,
            COALESCE(sum(duration_seconds), 0)::int AS total_seconds,
            COALESCE(round(avg(duration_seconds)), 0)::int AS avg_seconds,
            (count(*) FILTER (WHERE debrief->>'how_it_went' = 'Well'))::int AS went_well,
            (count(*) FILTER (WHERE debrief->>'how_it_went' = 'Poorly'))::int AS went_poorly,
            (count(*) FILTER (WHERE COALESCE(debrief->>'unprepared_for','') <> ''
                                 OR COALESCE(unanswered,'') <> ''))::int AS flagged_gaps
     FROM visits
     WHERE status = 'complete' AND duration_seconds IS NOT NULL
       AND checked_in_at > now() - ($1 || ' days')::interval`,
    [String(days)]
  );

  // What the rep could not answer, and what offices keep asking.
  //
  // The old form asked those as two questions — what you felt unprepared for,
  // and what they asked you — and a rep in a car park answered both with the
  // same sentence. 2.0 asks it once, as "questions you couldn't answer", and
  // that single answer is genuinely both: it is the question the office asked
  // and the gap we have. So it feeds both lists here rather than being
  // assigned to one and missing from the other.
  //
  // Which means a 2.0 visit appears under both headings. That is the right
  // answer for now and the wrong screen: the two headings should become one
  // when Review is rebuilt — see V2-NOTES.md.
  const line = (r, text) =>
    ({ site: r.site_name, rep: r.rep, when: r.checked_in_at, text });
  const gaps = rows
    .filter((r) => (r.debrief && r.debrief.unprepared_for) || r.unanswered)
    .map((r) => line(r, (r.debrief && r.debrief.unprepared_for) || r.unanswered));
  const questions = rows
    .filter((r) => (r.debrief && r.debrief.questions_asked) || r.unanswered)
    .map((r) => line(r, (r.debrief && r.debrief.questions_asked) || r.unanswered));

  // The talk-track coverage table used to be worked out here: which items got
  // ticked least, on the theory that an item nobody ticks either does not
  // matter or is being avoided.
  //
  // Nothing ticks them any more. The checklist came off the rep's screen in
  // 2.0 and the cheat sheets replaced it, so every row counted zero out of
  // zero and the table was a column of noughts that read as reps covering
  // nothing. Removed from the screen and from here; the stored talk track
  // and the `covered` column on old visits are untouched.

  // Where the practices stand, which is the one line on this screen that says
  // whether the driving is producing anything. Counted over the same window
  // and in a fixed order, so the shape of it is comparable week to week
  // rather than reshuffling as the numbers move.
  const stanceCount = new Map();
  for (const r of rows) {
    const k = r.debrief && r.debrief.practice_stance;
    if (stance.valid(k)) stanceCount.set(k, (stanceCount.get(k) || 0) + 1);
  }
  const stances = Object.keys(stance.STANCES).map((k) => ({
    stance: k,
    label: stance.STANCES[k].label,
    n: stanceCount.get(k) || 0,
  }));
  // Visits written up before the question existed. Named rather than folded
  // into a zero, because "we do not know" and "nobody said that" are
  // different answers.
  const stanceUnknown = rows.filter(
    (r) => !stance.valid(r.debrief && r.debrief.practice_stance)
  ).length;

  res.json({
    days, totals, gaps, questions, stances, stance_unknown: stanceUnknown,
    debriefs: rows,
  });
}));

module.exports = router;
