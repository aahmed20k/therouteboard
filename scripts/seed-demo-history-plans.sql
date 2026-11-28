-- Give the seeded November history the routes it came off.
--
-- seed-demo.sql writes visits straight into the visits table. That is fine for
-- the screens that only read visits, but the points gate divides verified
-- visits by planned stops for the month, and visits with no plan behind them
-- make that read 475% — a number no rep will ever see and the wrong thing to
-- teach from. This builds the day_plans and plan_stops those visits would have
-- come off, plus one unworked stop on most days so the rate lands where a
-- real good week lands rather than at a clean 100%.
--
-- Development only. Idempotent: it skips any (user, date) that already has a
-- plan, so it will not duplicate the live route for today or tomorrow.

BEGIN;

-- 1. A plan per (rep, day) that has completed visits and no plan yet.
WITH days AS (
  SELECT v.user_id,
         (v.checked_in_at AT TIME ZONE 'America/New_York')::date AS d,
         min(v.checked_in_at) AS first_at
    FROM visits v
   WHERE v.status = 'complete'
     AND v.checked_in_at >= date_trunc('month', CURRENT_DATE)
   GROUP BY 1, 2
)
INSERT INTO day_plans (user_id, plan_date, created_by, created_at)
SELECT d.user_id, d.d, d.user_id, d.first_at
  FROM days d
 WHERE NOT EXISTS (SELECT 1 FROM day_plans p
                    WHERE p.user_id = d.user_id AND p.plan_date = d.d);

-- 2. A done stop for each of those visits, in the order they happened.
INSERT INTO plan_stops (plan_id, site_id, seq, status, arrived_at,
                        arrival_meters, arrival_source)
SELECT p.id,
       v.site_id,
       row_number() OVER (PARTITION BY p.id ORDER BY v.checked_in_at),
       'done',
       v.checked_in_at,
       v.meters_from_site,
       'geofence'
  FROM visits v
  JOIN day_plans p
    ON p.user_id = v.user_id
   AND p.plan_date = (v.checked_in_at AT TIME ZONE 'America/New_York')::date
 WHERE v.status = 'complete'
   AND v.checked_in_at >= date_trunc('month', CURRENT_DATE)
   AND NOT EXISTS (SELECT 1 FROM plan_stops ps
                    WHERE ps.plan_id = p.id AND ps.site_id = v.site_id);

-- Nothing else is invented here. The gap between planned and verified comes
-- from seed-points-demo.sql, which deliberately writes a few visits that the
-- verification rules refuse — short ones, ones logged away from the address —
-- because that is what a real month looks like. Padding it with made-up
-- skipped stops to move the percentage would be inventing the number the
-- screenshot is meant to explain.

COMMIT;

SELECT u.name,
       (SELECT count(*) FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
         WHERE p.user_id = u.id
           AND p.plan_date >= date_trunc('month', CURRENT_DATE)
           AND p.plan_date <= CURRENT_DATE) AS planned_to_date,
       (SELECT count(*) FROM visits v
         WHERE v.user_id = u.id AND v.status = 'complete'
           AND v.meters_from_site <= 150
           AND v.duration_seconds >= 600
           AND v.debrief <> '{}'::jsonb
           AND v.checked_in_at >= date_trunc('month', CURRENT_DATE)) AS verified
  FROM users u
 WHERE u.role = 'rep'
 ORDER BY u.name;
