-- A day worth photographing.
--
-- Not a test fixture: this exists so the onboarding deck shows screens with
-- something on them. An empty Dashboard teaches nobody what the Dashboard is
-- for, and a screenshot of "Nothing planned from today on" is worse than no
-- screenshot.
--
-- It runs on top of scripts/clean-reset.sh, so it assumes the synthetic
-- practice list is loaded and the five accounts exist. Every name in it is
-- made up.
--
-- Everything is dated from the business day, the same one the app counts
-- from, so the screens read as today whenever this is run.

\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------- people --
CREATE TEMP VIEW who AS
  SELECT
    (SELECT id FROM users WHERE email = 'rep@example.test')     AS rep,
    (SELECT id FROM users WHERE email = 'manager@example.test') AS mgr,
    (SELECT id FROM users WHERE email = 'caller@example.test')  AS caller,
    (SELECT id FROM users WHERE email = 'intake@example.test')  AS intake;

CREATE TEMP VIEW biz AS
  SELECT (now() AT TIME ZONE 'America/New_York')::date AS today;

-- One cluster's worth of practices — nine, in this list — so a route looks
-- like a route rather than a list of places scattered across three counties.
CREATE TEMP TABLE picked AS
  SELECT s.id, row_number() OVER (ORDER BY s.id) AS n
    FROM sites s
   WHERE s.active AND s.lat IS NOT NULL
     AND s.cluster_id = (
       SELECT cluster_id FROM sites
        WHERE active AND cluster_id IS NOT NULL AND lat IS NOT NULL
        GROUP BY cluster_id
        ORDER BY count(*) DESC, cluster_id LIMIT 1)
   ORDER BY s.id;

-- Give them names people can say out loud. The synthetic list calls them
-- "HAMILTON Group 12", which is fine for a test and useless in a deck.
UPDATE sites s SET name = v.nm, name_verified = true
  FROM (VALUES
    (1,  'Sample Family Medicine'),
    (2,  'Sample North Rheumatology'),
    (3,  'Sample Allergy & Asthma'),
    (4,  'Sample Internal Medicine'),
    (5,  'Sample City Neurology'),
    (6,  'Sample Pulmonary Associates'),
    (7,  'Sample Gastroenterology'),
    (8,  'Sample Immunology Partners'),
    (9,  'Sample Primary Care')
  ) AS v(n, nm)
 WHERE s.id = (SELECT id FROM picked WHERE picked.n = v.n);

-- A spread of tiers, so the list is not a wall of one letter.
UPDATE sites SET tier = 'A', cadence_days = 14
 WHERE id IN (SELECT id FROM picked WHERE n IN (1,2,5,8));
UPDATE sites SET tier = 'B', cadence_days = 30
 WHERE id IN (SELECT id FROM picked WHERE n IN (3,4,7));

-- ------------------------------------------------------- today's route ----
-- Six stops: two done, one being worked, three to come. That shape is the
-- whole point of the screen and it cannot be seen on an empty day.
DELETE FROM plan_stops WHERE plan_id IN
  (SELECT id FROM day_plans WHERE user_id = (SELECT rep FROM who));
DELETE FROM day_plans WHERE user_id = (SELECT rep FROM who);

INSERT INTO day_plans (user_id, plan_date, zone_id, created_by, start_lat, start_lng,
                       start_at, start_source)
SELECT w.rep, b.today,
       (SELECT zone_id FROM sites WHERE id = (SELECT id FROM picked WHERE n = 1)),
       w.mgr, 39.3251, -84.4102,
       (b.today + time '08:12') AT TIME ZONE 'America/New_York', 'phone'
  FROM who w, biz b;

INSERT INTO plan_stops (plan_id, site_id, seq, status, en_route_at, arrived_at,
                        arrival_source, arrival_meters)
SELECT (SELECT max(id) FROM day_plans), p.id, p.n,
       CASE WHEN p.n <= 2 THEN 'done' WHEN p.n = 3 THEN 'arrived' ELSE 'pending' END,
       CASE WHEN p.n <= 3 THEN (SELECT today FROM biz) + time '08:30' + (p.n * interval '52 min') END,
       CASE WHEN p.n <= 3 THEN (SELECT today FROM biz) + time '08:48' + (p.n * interval '52 min') END,
       CASE WHEN p.n <= 3 THEN 'geofence' END,
       CASE WHEN p.n <= 3 THEN 34 + p.n * 11 END
  FROM picked p WHERE p.n <= 6;

-- The two that are done have visits behind them, with what was said.
INSERT INTO visits (site_id, user_id, plan_id, stop_id, checked_in_at, started_at, ended_at,
                    duration_seconds, outcome, status, met_who, met_name, contact_role,
                    went, note, next_step, covered, debrief)
SELECT p.id, w.rep, dp.id, ps.id,
       ps.arrived_at, ps.arrived_at, ps.arrived_at + interval '14 min', 840,
       CASE p.n WHEN 1 THEN 'coordinator' ELSE 'prescriber' END, 'complete',
       CASE p.n WHEN 1 THEN 'front_desk' ELSE 'prescriber' END,
       CASE p.n WHEN 1 THEN 'Dana at the front desk' ELSE 'Dr Whitfield' END,
       CASE p.n WHEN 1 THEN 'Referral coordinator' ELSE 'Prescriber' END,
       'good',
       CASE p.n
         WHEN 1 THEN 'Left the IG one-pager. Dana says Dr Alvarez signs referrals on Tuesdays and Thursdays only.'
         ELSE 'Asked about turnaround on IG starts. Said they have two patients who are struggling with the hospital copay.'
       END,
       CASE p.n WHEN 1 THEN 'revisit' ELSE 'has_patient' END,
       '["IG"]'::jsonb, '{"notes":"Good door. Worth the cadence."}'::jsonb
  FROM picked p
  CROSS JOIN who w
  JOIN day_plans dp ON dp.user_id = w.rep AND dp.plan_date = (SELECT today FROM biz)
  JOIN plan_stops ps ON ps.plan_id = dp.id AND ps.site_id = p.id
 WHERE p.n <= 2;

-- A fortnight of history, so Review and the charts are not flat.
INSERT INTO visits (site_id, user_id, checked_in_at, outcome, status, met_who, went, note, covered)
SELECT p.id, (SELECT rep FROM who),
       ((SELECT today FROM biz) - (p.n * 2)::int) + time '10:20',
       'coordinator', 'complete', 'front_desk', 'good',
       'Dropped in. Took the therapy list and asked who handles infusion referrals.',
       '["IG"]'::jsonb
  FROM picked p WHERE p.n BETWEEN 4 AND 9;

-- ------------------------------------------------------- the call list ----
-- Four reasons a practice lands on a caller's queue, one of each, so the
-- "why it is on the list" column means something in the screenshot.
DELETE FROM calls WHERE site_id IN (SELECT id FROM picked);

-- A callback promised for today.
INSERT INTO calls (site_id, user_id, called_at, outcome, spoke_with, contact_role,
                   next_action, callback_on, callback_at, note, direction)
SELECT (SELECT id FROM picked WHERE n = 7), (SELECT caller FROM who),
       ((SELECT today FROM biz) - 3)::date + time '14:05',
       'callback', 'Marisol', 'Front desk', 'call back',
       (SELECT today FROM biz),
       ((SELECT today FROM biz) + time '14:30') AT TIME ZONE 'America/New_York',
       'Asked to be rung back after two. Referral coordinator is part-time.', 'out';

-- One that went to voicemail twice.
INSERT INTO calls (site_id, user_id, called_at, outcome, note, direction)
SELECT (SELECT id FROM picked WHERE n = 9), (SELECT caller FROM who),
       ((SELECT today FROM biz) - d::int) + time '11:15', 'voicemail',
       'Rang out. No machine the second time.', 'out'
  FROM generate_series(1, 2) d;

-- One reached and qualified, with a booked visit on a day the rep is out.
INSERT INTO calls (site_id, user_id, called_at, outcome, spoke_with, contact_role,
                   note, appointment_at, direction)
SELECT (SELECT id FROM picked WHERE n = 5), (SELECT caller FROM who),
       ((SELECT today FROM biz) - 1)::date + time '09:40',
       'reached', 'Tasha Greer', 'Practice manager',
       'Sees reps Tuesday and Thursday mornings. Dr Nunez is in Mon/Wed/Fri.',
       (((SELECT today FROM biz) + 1) + time '09:30') AT TIME ZONE 'America/New_York', 'out';

-- ------------------------------------------------------------ referrals ---
INSERT INTO referrals (site_id, provider_id, received_date, therapy, status, logged_by, note)
SELECT p.id,
       (SELECT id FROM providers WHERE site_id = p.id ORDER BY id LIMIT 1),
       (SELECT today FROM biz) - (p.n - 1)::int, 'IG',
       CASE WHEN p.n = 1 THEN 'accepted' WHEN p.n = 2 THEN 'received' ELSE 'accepted' END,
       (SELECT intake FROM who),
       'Faxed in. Reference number on the cover sheet.'
  FROM picked p WHERE p.n <= 4;

-- Something the field heard that intake has not logged yet.
UPDATE sites SET lead = 'lead',
       lead_at = now() - interval '2 days',
       lead_by = (SELECT rep FROM who),
       lead_note = 'Dr Whitfield said they have a patient starting IG next month.',
       expects_referral_at = now() - interval '2 days',
       expects_referral_by = (SELECT rep FROM who)
 WHERE id = (SELECT id FROM picked WHERE n = 2);

-- ------------------------------------------------- an address that is wrong
INSERT INTO site_address_flags (site_id, raised_by, kind, note, lat, lng, accuracy_m)
SELECT (SELECT id FROM picked WHERE n = 8), (SELECT rep FROM who), 'someone_else',
       'This is a dental office. Nobody here has heard of them.',
       39.2402, -84.3771, 11;

-- --------------------------------------------------------- where they are -
DELETE FROM rep_positions WHERE user_id = (SELECT rep FROM who);
INSERT INTO rep_positions (user_id, lat, lng, accuracy_m, eta_minutes, distance_mi, updated_at)
SELECT w.rep, s.lat + 0.004, s.lng - 0.003, 9, 6, 1.8, now() - interval '3 min'
  FROM who w, sites s WHERE s.id = (SELECT id FROM picked WHERE n = 4);

COMMIT;

SELECT 'demo ready: '
  || (SELECT count(*) FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
       WHERE p.plan_date = (now() AT TIME ZONE 'America/New_York')::date) || ' stops today, '
  || (SELECT count(*) FROM visits) || ' visits, '
  || (SELECT count(*) FROM calls) || ' calls, '
  || (SELECT count(*) FROM referrals) || ' referrals' AS seeded;
