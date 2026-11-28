-- Evidence for the progression screenshots.
--
-- Deliberately seeds the *evidence*, not the stage. scripts/backfill-stages.js
-- then derives the stages from it, which means the screenshots are produced
-- by the same path production will take rather than by a script that wrote
-- the answer it wanted to photograph.
--
-- Development only. The demo database already diverges from the test fixture
-- (see V2-NOTES.md); run scripts/clean-reset.sh before any full-suite run.
--
-- Safe to run twice: each pick ranks every active practice, so the same set
-- is chosen each run, and the guard against re-writing is on the UPDATE. An
-- earlier version ranked only the unset rows, which quietly seeded a second
-- 46 practices on the second run.

BEGIN;

-- A named referral contact for a spread of practices. This is the field a
-- caller's own form writes, and it is what earns Contact named.
WITH picked AS (
  SELECT s.id,
         row_number() OVER (ORDER BY s.opportunity_score DESC NULLS LAST, s.id) AS rn
    FROM sites s
   WHERE s.active
)
UPDATE sites s
   SET referral_contact = (ARRAY[
         'Donna Reyes','Marcy Hill','Theresa Okafor','Gail Brennan','Paula Nguyen',
         'Rosa Delgado','Yvette Hanks','Carla Simmons','Bette Alvarez','Noreen Pike'
       ])[1 + (p.rn % 10)],
       referral_contact_role = 'Referral coordinator',
       intel_verified_at = now() - ((20 + (p.rn * 3) % 90) || ' days')::interval,
       updated_at = now()
  FROM picked p
 WHERE s.id = p.id AND p.rn <= 46
   AND COALESCE(btrim(s.referral_contact), '') = '';

-- The four questions, on rather fewer. A practice that has been qualified is
-- one somebody actually sat down with.
WITH picked AS (
  SELECT s.id, row_number() OVER (ORDER BY s.opportunity_score DESC NULLS LAST, s.id) AS rn
    FROM sites s
   WHERE s.active AND COALESCE(btrim(s.referral_contact), '') <> ''
)
UPDATE sites s
   SET qual_in_house = (ARRAY['none','some','some','all','none'])[1 + (p.rn % 5)],
       qual_in_house_drugs = CASE WHEN (p.rn % 5) IN (1, 2, 3)
         THEN (ARRAY['Product X','Product X, Product Y','Product Z','Product W, Product X'])[1 + (p.rn % 4)]
         ELSE NULL END,
       qual_chair_wait = (ARRAY[
         'about 3 weeks','4–6 weeks','same week','not taking new ones until January',
         'two weeks'])[1 + (p.rn % 5)],
       qual_sends_to = (ARRAY['right','right','partly','wrong','right'])[1 + (p.rn % 5)],
       qual_sends_to_note = CASE WHEN (p.rn % 5) IN (2, 3)
         THEN 'Moved most of it to the hospital outpatient centre last year.' ELSE NULL END,
       qual_forced_out = (ARRAY[
         'Anthem','Anthem and Medicare Advantage','UHC','Caresource, Molina',
         'Anthem for IG only'])[1 + (p.rn % 5)],
       qual_at = now() - ((8 + (p.rn * 5) % 70) || ' days')::interval,
       qual_by = (SELECT id FROM users WHERE email = 'caller@example.test'),
       updated_at = now()
  FROM picked p
 WHERE s.id = p.id AND p.rn <= 24 AND s.qual_in_house IS NULL;

-- DEMO ONLY, and the one thing in here that must never be done to the real
-- database.
--
-- Only 8 of the 50 visits in this database were logged on the 2.0 form, so
-- there is almost nothing for the stage machine to read. For screenshots,
-- the old-form visits are given a met_who derived from their outcome column.
--
-- 044_debrief_v2.sql considered exactly this mapping for production and
-- rejected it on 20 Nov, for a good reason: outcome 'staff' could be an
-- office manager or the front desk, and those two land on opposite sides of
-- every rule that reads met_who. A wrong mapping is worse than a blank,
-- because a blank reads as "old form" and a wrong one reads as fact.
-- scripts/backfill-stages.js does not do this and must not learn to.
UPDATE visits
   SET met_who = CASE outcome
         WHEN 'prescriber'  THEN 'prescriber'
         WHEN 'coordinator' THEN 'coordinator'
         WHEN 'staff'       THEN 'office_manager'
         WHEN 'closed'      THEN 'nobody'
         ELSE 'front_desk' END
 WHERE status = 'complete' AND met_who IS NULL;

-- A name and a role on the visits that got past the desk, and a meeting on
-- some of them. visit_type is the only field that can say a meeting actually
-- happened, so it is the one that earns Engaged.
UPDATE visits v
   SET met_name = COALESCE(NULLIF(btrim(v.met_name), ''), s.referral_contact),
       visit_type = CASE WHEN (v.id % 4) = 0 THEN 'lunch'
                         WHEN (v.id % 7) = 0 THEN 'booked_meeting'
                         ELSE 'drop_in' END
  FROM sites s
 WHERE s.id = v.site_id
   AND v.status = 'complete'
   AND v.met_who IN ('prescriber','coordinator','office_manager')
   AND (v.visit_type IS NULL OR COALESCE(btrim(v.met_name), '') = '')
   AND COALESCE(btrim(s.referral_contact), '') <> '';

-- Where a visit got no further than the desk, the debrief now records why it
-- did not move. One of the six reasons, not invented prose.
UPDATE visits
   SET no_move_reason = (ARRAY['right_person_out','next_step_booked','not_interested',
                               'uses_another_provider','infuses_everything','other'])[1 + (id % 6)]
 WHERE status = 'complete'
   AND met_who IN ('front_desk','nobody')
   AND no_move_reason IS NULL;

-- A few things on the books, so the goal lines and the exec's stop card have
-- something to name.
UPDATE visits v
   SET booked_kind = (ARRAY['lunch','in_service','meeting','revisit'])[1 + (v.id % 4)],
       next_step_on = CURRENT_DATE + (3 + (v.id % 21))
  FROM sites s
 WHERE s.id = v.site_id
   AND v.status = 'complete'
   AND v.visit_type = 'drop_in'
   AND v.booked_kind IS NULL
   AND (v.id % 3) = 0;

-- Lunches at qualified practices that have not referred yet, so Engaged is
-- represented. The demo's 50 visits cluster on a handful of practices, and
-- both of the ones that had held a meeting already had referrals — which put
-- them at stage 5 and left Engaged empty.
INSERT INTO visits (site_id, user_id, plan_id, checked_in_at, started_at, ended_at,
                    duration_seconds, outcome, status, met_who, met_name, went,
                    visit_type, next_step, meters_from_site, debrief, covered)
SELECT s.id,
       (SELECT id FROM users WHERE email = 'rep@example.test'),
       NULL,
       now() - ((6 + (p.rn * 4)) || ' days')::interval,
       now() - ((6 + (p.rn * 4)) || ' days')::interval,
       now() - ((6 + (p.rn * 4)) || ' days')::interval + interval '52 minutes',
       3120, 'coordinator', 'complete', 'coordinator', s.referral_contact, 'good',
       CASE WHEN (p.rn % 2) = 0 THEN 'lunch' ELSE 'booked_meeting' END,
       'revisit', 41,
       '{"how_it_went":"Well","practice_stance":"interested"}'::jsonb,
       '["IG"]'::jsonb
  FROM (SELECT s.id, row_number() OVER (ORDER BY s.id) AS rn
          FROM sites s
         WHERE s.active AND s.qual_in_house IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM referrals r WHERE r.site_id = s.id)
       ) p
  JOIN sites s ON s.id = p.id
 WHERE p.rn <= 9
   AND NOT EXISTS (SELECT 1 FROM visits v
                    WHERE v.site_id = s.id AND v.visit_type IN ('lunch','booked_meeting'));

-- One practice that was referring and went quiet, so Lapsed is visible. Its
-- referrals are pushed back past the 90-day mark that src/stages.js and the
-- points add-on both call dormant.
UPDATE referrals
   SET received_date = received_date - 140
 WHERE site_id = (SELECT s.id FROM sites s
                   WHERE s.active
                     AND (SELECT count(*) FROM referrals r WHERE r.site_id = s.id) >= 2
                   ORDER BY s.id DESC LIMIT 1)
   AND received_date > CURRENT_DATE - 90;

-- Two practices parked by a manager, with a reason, so the hold states are
-- visible on the dashboard and the practice page.
UPDATE sites
   SET stage_hold = 'not_a_fit',
       stage_hold_reason = 'Infuse everything in-house and bill for it themselves.',
       stage_hold_at = now() - interval '26 days',
       stage_hold_by = (SELECT id FROM users WHERE email = 'manager@example.test'),
       updated_at = now()
 WHERE NOT EXISTS (SELECT 1 FROM sites WHERE stage_hold = 'not_a_fit')
   AND id = (SELECT id FROM sites WHERE active AND stage_hold IS NULL
              AND qual_in_house = 'all' ORDER BY id LIMIT 1);

UPDATE sites
   SET stage_hold = 'calls_only',
       stage_hold_reason = 'Asked us not to visit. Happy to be called twice a year.',
       stage_hold_at = now() - interval '12 days',
       stage_hold_by = (SELECT id FROM users WHERE email = 'manager@example.test'),
       updated_at = now()
 WHERE NOT EXISTS (SELECT 1 FROM sites WHERE stage_hold = 'calls_only')
   AND id = (SELECT id FROM sites WHERE active AND stage_hold IS NULL
              AND qual_sends_to = 'wrong' ORDER BY id LIMIT 1);

-- One practice stuck: visited three times and no further on than it was two
-- cadences ago. Backdating stage_since is the whole trick — the stall rule
-- measures from it, and every practice the backfill moved has a recent one.
--
-- Anchored to the practice's own visit history rather than to a fixed date,
-- because this database's visits were seeded with backdated timestamps that
-- sit before the site rows were created: stage_since = created_at then
-- counts none of them. Production creates the practice before anyone visits
-- it, so the live fill does not have this problem.
UPDATE sites s
   SET stage_since = ev.first_visit - interval '10 days'
  FROM (SELECT v.site_id, min(v.checked_in_at) AS first_visit, count(*) AS n
          FROM visits v WHERE v.status = 'complete'
         GROUP BY v.site_id HAVING count(*) >= 3) ev
 WHERE s.id = ev.site_id
   AND s.active AND s.stage_hold IS NULL
   AND s.stage < 3
   AND s.stage_since > ev.first_visit;

-- Credited advances, so Review's per-person block has something in it.
--
-- DEMO ONLY. The backfill cannot credit anybody for history: it works from
-- visits and referrals that predate the feature, and nothing in them says
-- who earned the stage. Those rows are cause='backfill' with no user, and
-- Review excludes them on purpose — nobody moved 48 practices on the morning
-- this shipped.
--
-- These stand in for the advances that will accrue through the real path
-- once people are using it. Each one is attached to a practice that actually
-- reached that stage, and to the person whose visit or call is on the
-- record for it.
INSERT INTO site_stage_events (site_id, from_stage, to_stage, cause, user_id, created_at)
SELECT s.id, s.stage - 1, s.stage,
       CASE WHEN s.stage = 2 THEN 'qualification'
            WHEN s.stage = 1 THEN 'call'
            ELSE 'debrief' END,
       CASE WHEN s.stage <= 2
              THEN (SELECT id FROM users WHERE email = 'caller@example.test')
              ELSE (SELECT id FROM users WHERE email = 'rep@example.test') END,
       s.stage_since
  FROM sites s
 WHERE s.active AND s.stage BETWEEN 1 AND 3
   AND s.stage_since > now() - interval '60 days'
   AND NOT EXISTS (SELECT 1 FROM site_stage_events e
                    WHERE e.site_id = s.id AND e.cause <> 'backfill');

COMMIT;

SELECT
  (SELECT count(*) FROM sites WHERE active AND COALESCE(btrim(referral_contact),'') <> '')
    AS named_contacts,
  (SELECT count(*) FROM sites WHERE active AND qual_in_house IS NOT NULL) AS qualified,
  (SELECT count(*) FROM visits WHERE visit_type IN ('booked_meeting','lunch')) AS meetings_held,
  (SELECT count(*) FROM visits WHERE booked_kind IS NOT NULL) AS things_booked,
  (SELECT count(*) FROM sites WHERE stage_hold IS NOT NULL) AS parked;
