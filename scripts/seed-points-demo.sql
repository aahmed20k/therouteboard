-- Plausible field activity that the points rules can actually score.
-- Development only. Nothing here runs in production.
--
-- The existing demo seed writes visits with no debrief and no realistic
-- duration, which every verification rule correctly refuses — so it proves
-- nothing. This one writes days that look like a rep's real days: most
-- visits verified, a few not, for the reasons that happen in the field.
--
-- DO NOT run the test suite against a database this has been loaded into.
-- It puts visits and referrals on the highest-scoring practices, which
-- reorders the call queue — and the browser suites assert on which practice
-- comes up first. Nine of them failed that way once, which cost an hour
-- working out that the tests were right and the data was wrong. Reset with
-- scripts/clean-reset.sh before running tests.
BEGIN;

CREATE TEMP TABLE who AS
  SELECT DISTINCT ON (role) role, id FROM users
   WHERE active AND role IN ('rep','caller','manager','intake')
   ORDER BY role, id;

-- --- verified visits: inside the fence, long enough, written up -------------
INSERT INTO visits (site_id, user_id, checked_in_at, started_at, ended_at, status,
                    outcome, duration_seconds, meters_from_site, contact_name,
                    contact_role, debrief, covered)
SELECT s.id,
       (SELECT id FROM who WHERE role='rep'),
       now() - (n || ' days')::interval - interval '5 hours',
       now() - (n || ' days')::interval - interval '5 hours',
       now() - (n || ' days')::interval - interval '4 hours',
       'complete',
       (ARRAY['coordinator','prescriber','staff'])[1 + (n % 3)],
       -- comfortably over the ten-minute floor, with some variety
       720 + (n % 9) * 120,
       -- inside the 250m fence
       25 + (n % 120),
       (ARRAY['Dana Whitfield','Marcy Hall','Tom Ruiz'])[1 + (n % 3)],
       -- every third one gets past the desk to somebody who decides
       (ARRAY['referral coordinator','receptionist','office manager'])[1 + (n % 3)],
       jsonb_build_object(
         'practice_stance', (ARRAY['warm','neutral','interested'])[1 + (n % 3)],
         'asked_for_referrals', true,
         'left_materials', (n % 2 = 0)),
       '[]'::jsonb
  FROM (SELECT id, row_number() OVER (ORDER BY tier, id) AS rn FROM sites WHERE active) s
  CROSS JOIN generate_series(2, 20) AS n
 WHERE s.rn <= 3;

-- --- three that should NOT score, one per reason ----------------------------
INSERT INTO visits (site_id, user_id, checked_in_at, started_at, ended_at, status,
                    outcome, duration_seconds, meters_from_site, debrief)
SELECT s.id, (SELECT id FROM who WHERE role='rep'),
       now() - (v.d || ' days')::interval, now() - (v.d || ' days')::interval,
       now() - (v.d || ' days')::interval + interval '20 minutes',
       'complete', 'staff', v.secs, v.metres, v.brief
  FROM (SELECT id, row_number() OVER (ORDER BY id DESC) AS rn FROM sites WHERE active) s
  CROSS JOIN (VALUES
      (3, 900,  NULL::double precision, '{"practice_stance":"warm"}'::jsonb),  -- no GPS fix
      (4, 900,  4200,                   '{"practice_stance":"warm"}'::jsonb),  -- miles away
      (5, 240,  60,                     '{"practice_stance":"warm"}'::jsonb),  -- four minutes
      (6, 900,  60,                     '{}'::jsonb)                           -- no write-up
    ) AS v(d, secs, metres, brief)
 WHERE s.rn = 1;

-- --- a route that was actually driven ---------------------------------------
-- Every stop done, so the day closes and adherence can be scored.
INSERT INTO day_plans (user_id, plan_date, created_by)
SELECT (SELECT id FROM who WHERE role='rep'), CURRENT_DATE - 1,
       (SELECT id FROM who WHERE role='manager')
 WHERE NOT EXISTS (
   SELECT 1 FROM day_plans WHERE user_id = (SELECT id FROM who WHERE role='rep')
     AND plan_date = CURRENT_DATE - 1);

INSERT INTO plan_stops (plan_id, site_id, seq, status)
SELECT p.id, s.id, s.rn, 'done'
  FROM day_plans p
  CROSS JOIN (SELECT id, row_number() OVER (ORDER BY tier, id) AS rn
                FROM sites WHERE active LIMIT 6) s
 WHERE p.user_id = (SELECT id FROM who WHERE role='rep')
   AND p.plan_date = CURRENT_DATE - 1
   AND NOT EXISTS (SELECT 1 FROM plan_stops x WHERE x.plan_id = p.id);

-- --- referrals that arrive AFTER those visits, so attribution has something --
INSERT INTO referrals (site_id, received_date, therapy, status)
SELECT s.id, CURRENT_DATE - (n * 3), 'ig',
       (ARRAY['received','accepted','started'])[1 + (n % 3)]
  FROM (SELECT id, row_number() OVER (ORDER BY tier, id) AS rn FROM sites WHERE active) s
  CROSS JOIN generate_series(0, 2) AS n
 WHERE s.rn <= 3;

COMMIT;
