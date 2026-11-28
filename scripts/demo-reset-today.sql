-- Put today's demo day back to the moment the screenshots are taken from:
-- the rep standing outside stop 3, arrived, visit not yet started.
--
-- The capture scripts drive the real app, so they leave real state behind —
-- a started visit, a stop moved to in_encounter. Run this before each capture
-- pass so every run shoots the same day.
--
-- Development only. Touches today's plan for the demo rep and nothing else.

BEGIN;

DELETE FROM visits
 WHERE user_id = (SELECT id FROM users WHERE email = 'rep@example.test')
   AND status <> 'complete';

UPDATE plan_stops ps
   SET status = 'arrived',
       arrived_at = now() - interval '4 minutes',
       arrival_lat = 39.3251, arrival_lng = -84.4102,
       arrival_meters = 67, arrival_source = 'geofence'
  FROM day_plans p
 WHERE p.id = ps.plan_id
   AND p.plan_date = CURRENT_DATE
   AND p.user_id = (SELECT id FROM users WHERE email = 'rep@example.test')
   AND ps.seq = 3;

UPDATE plan_stops ps
   SET status = 'pending', arrived_at = NULL, arrival_lat = NULL,
       arrival_lng = NULL, arrival_meters = NULL, arrival_source = NULL,
       en_route_at = NULL, skip_reason = NULL, skip_note = NULL
  FROM day_plans p
 WHERE p.id = ps.plan_id
   AND p.plan_date = CURRENT_DATE
   AND p.user_id = (SELECT id FROM users WHERE email = 'rep@example.test')
   AND ps.seq > 3;

UPDATE day_plans
   SET ended_at = NULL, ended_lat = NULL, ended_lng = NULL
 WHERE plan_date = CURRENT_DATE
   AND user_id = (SELECT id FROM users WHERE email = 'rep@example.test');

COMMIT;

SELECT ps.seq, ps.status, s.name
  FROM plan_stops ps
  JOIN day_plans p ON p.id = ps.plan_id
  JOIN sites s ON s.id = ps.site_id
 WHERE p.plan_date = CURRENT_DATE
   AND p.user_id = (SELECT id FROM users WHERE email = 'rep@example.test')
 ORDER BY ps.seq;
