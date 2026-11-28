const db = require('./db');
const stages = require('./stages');
const scoring = require('./scoring');
const { intelLine, OUTCOMES } = require('./callqueue');

// One canonical site projection. Derived fields:
//   last_visit_at  — last visit that actually counted. A visit logged as
//                    "office closed" deliberately does NOT reset the clock, so
//                    the site stays due and comes back around tomorrow.
//   last_outcome   — last outcome of any kind, so the declined/closed modifiers
//                    still apply to the score.
//   referrals_90   — referrals received from this site in the last 90 days.
const SITE_SELECT = `
  SELECT s.*, z.name AS zone,
         au.name                     AS assigned_to_name,
         eff.checked_in_at           AS last_visit_at,
         any_v.outcome               AS last_outcome,
         any_v.checked_in_at         AS last_touch_at,
         COALESCE(ref.cnt, 0)        AS referrals_90,
         COALESCE(vc.cnt, 0)         AS visit_count,
         rtr.name                    AS router_name,
         rtr.role                    AS router_role,
         rtr.phone                   AS router_phone
  FROM sites s
  LEFT JOIN zones z ON z.id = s.zone_id
  LEFT JOIN users au ON au.id = s.assigned_to
  LEFT JOIN LATERAL (
    SELECT v.checked_in_at FROM visits v
    WHERE v.site_id = s.id AND v.status = 'complete' AND v.outcome <> 'closed'
    ORDER BY v.checked_in_at DESC LIMIT 1
  ) eff ON TRUE
  LEFT JOIN LATERAL (
    SELECT v.outcome, v.checked_in_at FROM visits v
    WHERE v.site_id = s.id AND v.status = 'complete'
    ORDER BY v.checked_in_at DESC LIMIT 1
  ) any_v ON TRUE
  LEFT JOIN LATERAL (
    SELECT count(*)::int AS cnt FROM referrals r
    WHERE r.site_id = s.id AND r.received_date > current_date - 90
  ) ref ON TRUE
  LEFT JOIN LATERAL (
    SELECT count(*)::int AS cnt FROM visits v
    WHERE v.site_id = s.id AND v.status = 'complete'
  ) vc ON TRUE
  -- The one person every infusion referral at this practice goes through,
  -- once somebody has found out who that is. At a practice with thirty
  -- prescribers it is the difference between a list of names and a way in.
  LEFT JOIN LATERAL (
    SELECT c.name, c.role, c.phone FROM site_contacts c
    WHERE c.site_id = s.id AND c.routes_referrals
    ORDER BY c.id LIMIT 1
  ) rtr ON TRUE
`;

function decorate(row, cfg) {
  const why = scoring.whyNow(row);
  const weights = (cfg && cfg.therapy_weights) || {};
  const t = scoring.therapyProfile(row, weights);
  // the share of relevant prescribers already splitting, across every line we
  // chase — falling back to the IG numbers where no mix has been imported
  const base = t.providers || Number(row.n_ig || row.n_providers || 0);
  const split = t.providers ? t.split : Number(row.n_split || 0);
  return {
    ...row,
    score: scoring.score(row, cfg),
    overdue: scoring.isOverdue(row),
    why_now: why.text,
    why_overdue: why.overdue,
    opportunity: scoring.opportunityLine(row, weights),
    pitch: scoring.pitch(row, weights),
    // How far the practice has got, and the one thing that would move it on.
    // Here rather than only in getSite because the exec's stop card needs it
    // too, and the plan's stops come through this same function.
    //
    // No booked date at this level: working out what is on the books costs a
    // query per practice, which is fine for one and not for a list of 215.
    // getSite adds it, so the practice page says "Lunch booked for Dec 9"
    // where the stop card says only "Hold a lunch or meeting".
    stage_label: stages.label(row.stage),
    stage_goal: stages.goal(row, null),
    lead_therapy: scoring.leadTherapy(row, weights),
    therapy_lines: t.providers ? t.lines : 0,
    win_pct: base ? split / base : 0,
    // what the phones established about this practice, as one readable line,
    // and how old it is — a rep needs to know which of the two it is
    intel_line: intelLine(row),
    intel_age_days: row.intel_verified_at
      ? Math.round((Date.now() - new Date(row.intel_verified_at).getTime()) / 86400000)
      : null,
  };
}

// The scoring config plus the per-line weights, which are kept in their own
// setting so a manager can retune priorities without touching the formula.
async function scoringConfig() {
  const [cfg, weights] = await Promise.all([
    db.getSetting('scoring', {}),
    db.getSetting('therapy_weights', {}),
  ]);
  return { ...cfg, therapy_weights: { ...(cfg.therapy_weights || {}), ...(weights || {}) } };
}

async function listSites({ activeOnly = true } = {}) {
  const cfg = await scoringConfig();
  const rows = await db.many(`${SITE_SELECT} ${activeOnly ? 'WHERE s.active' : ''}`);
  return rows.map((r) => decorate(r, cfg));
}

async function getSite(id) {
  const cfg = await scoringConfig();
  const row = await db.one(`${SITE_SELECT} WHERE s.id = $1`, [id]);
  if (!row) return null;
  const site = decorate(row, cfg);
  site.providers = await db.many(
    `SELECT p.id, p.npi, p.name, p.credential, p.specialty, p.subspecialty,
            p.is_ig_relevant, p.sends_to_org, p.send_share, p.org_category,
            p.active, p.added_by_hand, p.edited_fields,
            COALESCE(
              -- send_share and the hand-set marks are new here: the card now
              -- shows each line's own destination rather than one rollup for
              -- the prescriber, and has to say which ones somebody corrected.
              (SELECT json_agg(json_build_object(
                 'code', t.code, 'name', t.name,
                 'claims', pt.claims, 'patients', pt.patients,
                 'sends_to_org', pt.sends_to_org, 'org_category', pt.org_category,
                 'send_share', pt.send_share, 'set_by_hand', pt.set_by_hand,
                 'added_by_hand', pt.added_by_hand, 'note', pt.note,
                 'set_at', pt.set_at, 'set_by_name', u.name)
                 ORDER BY t.sort_order)
                 FROM provider_therapies pt
                 JOIN therapies t ON t.id = pt.therapy_id
                 LEFT JOIN users u ON u.id = pt.set_by
                WHERE pt.provider_id = p.id),
              '[]'::json) AS therapies
     FROM providers p
     -- Somebody taken off by hand is still listed, inactive, so a removal
     -- made by mistake can be undone from the same place it was made. One the
     -- importer deactivated stays hidden: that is the file's business and
     -- there is nothing for a person to undo.
     WHERE p.site_id = $1 AND (p.active OR p.deactivated_by_hand)
     -- Prescribers on a line we actually serve come first, whichever line that
     -- is. This used to sort IG-relevant to the top, which put an immunologist
     -- above a pulmonologist on a practice imported from the asthma book.
     -- is_ig_relevant stays as the tiebreaker for a list with no therapy
     -- column at all, where it is the only signal there is.
     ORDER BY p.active DESC,
              EXISTS (SELECT 1 FROM provider_therapies pt
                       WHERE pt.provider_id = p.id) DESC,
              p.is_ig_relevant DESC, p.name`,
    [id]
  );
  site.contacts = await db.many(
    `SELECT c.id, c.name, c.role, c.phone, c.email, c.notes, c.created_at,
            c.routes_referrals, u.name AS added_by
     FROM site_contacts c LEFT JOIN users u ON u.id = c.created_by
     -- The one who routes referrals goes first. At a practice with thirty
     -- prescribers that name is the whole answer, and it should not be
     -- eleventh in a list ordered by who happened to be written down last.
     WHERE c.site_id = $1 ORDER BY c.routes_referrals DESC, c.created_at DESC`,
    [id]
  );
  // What the phones have done here. Without this the practice card showed
  // visits and nothing else, so a caller could ring an office, be blocked at
  // reception and log it, and a manager opening that practice ten seconds
  // later saw no sign anybody had called at all — the call was in the log,
  // just nowhere near the practice it was about.
  site.recent_calls = (await db.many(
    `SELECT c.id, c.called_at, c.outcome, c.spoke_with, c.contact_role, c.note,
            c.next_action, c.callback_on, c.callback_at, c.appointment_at, u.name AS caller
     FROM calls c LEFT JOIN users u ON u.id = c.user_id
     WHERE c.site_id = $1 ORDER BY c.called_at DESC LIMIT 10`,
    [id]
    // The words with the row, so the screen showing it does not have to keep
    // its own copy of the outcome list and drift from this one.
  )).map((c) => ({ ...c, outcome_label: OUTCOMES[c.outcome] || c.outcome }));
  site.recent_visits = await db.many(
    `SELECT v.id, v.checked_in_at, v.outcome, v.contact_name, v.contact_role,
            v.note, v.next_action, v.next_visit_due, v.meters_from_site,
            v.duration_seconds, v.debrief, v.covered, u.name AS rep,
            -- The 2.0 answers, so a history row can say what happened
            -- ("met Dana · 27 min · good") instead of naming an outcome
            -- code. A visit from before the new form has these null and
            -- reads from the old fields, which is the whole reason they
            -- were never backfilled.
            v.met_who, v.met_name, v.went, v.next_step, v.unanswered
     FROM visits v LEFT JOIN users u ON u.id = v.user_id
     WHERE v.site_id = $1 AND v.status = 'complete'
     ORDER BY v.checked_in_at DESC LIMIT 20`,
    [id]
  );
  // What came of any of it. A practice record that shows visits and calls
  // but not referrals answers "how much work went in" and not "did it
  // work", which is the only question anybody is really asking when they
  // open one of these.
  site.recent_referrals = await db.many(
    `SELECT r.id, r.received_date::text AS received_date, r.status, r.therapy,
            r.attributed_kind, r.attributed_visit_id, r.attributed_call_id,
            r.days_after, u.name AS credited_to
     FROM referrals r LEFT JOIN users u ON u.id = r.attributed_user_id
     WHERE r.site_id = $1 ORDER BY r.received_date DESC LIMIT 20`,
    [id]
  );

  // How far the practice has got, and the one thing that would move it on.
  //
  // Derived here rather than left to a second request from the sheet,
  // because the stage block is the first thing on the practice page and a
  // separate fetch would draw it a moment after everything else — on a
  // phone, as a jump.
  //
  // s.* already carries stage, stage_since, stage_hold and the four
  // questions; what the rules add is the sentence and the two flags.
  {
    // Its own query rather than three more subselects on SITE_SELECT, which
    // the practice list also runs — over 215 rows, to draw a block that only
    // the single-practice view shows.
    const ev = await db.one(
      `SELECT (SELECT count(*) FROM visits v
                WHERE v.site_id = $1 AND v.status = 'complete'
                  AND ($2::timestamptz IS NULL OR v.checked_in_at >= $2)
              )::int AS visits_since_stage,
              (SELECT max(r.received_date) FROM referrals r WHERE r.site_id = $1)
                AS last_referral_at,
              (SELECT json_build_object('kind', v.booked_kind, 'on', v.next_step_on)
                 FROM visits v
                WHERE v.site_id = $1 AND v.booked_kind IS NOT NULL
                  AND v.next_step_on >= CURRENT_DATE
                ORDER BY v.next_step_on LIMIT 1) AS next_booked`,
      [id, site.stage_since || null]
    ) || {};
    site.visits_since_stage = Number(ev.visits_since_stage || 0);
    site.next_booked = ev.next_booked || null;
    const facts = {
      visits_since_stage: site.visits_since_stage,
      cadence_days: Number(site.cadence_days || 90),
      last_referral_at: ev.last_referral_at || null,
    };
    site.stage_label = stages.label(site.stage);
    site.stage_goal = stages.goal(site, site.next_booked || null);
    site.stage_missing = stages.missingQuestions(site);
    site.stage_stalled = stages.stalled(site, facts);
    site.stage_lapsed = stages.lapsed(site, facts);
  }
  return site;
}

module.exports = { SITE_SELECT, decorate, listSites, getSite, scoringConfig };
