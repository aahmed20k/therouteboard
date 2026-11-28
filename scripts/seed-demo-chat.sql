-- One practice thread worth showing.
--
-- The whole point of a thread hanging off a practice is that the caller who
-- could not get past the front desk and the rep who is about to walk into it
-- are in the same one. An empty Messages screen cannot teach that, so this
-- seeds the exchange a real week produces.
--
-- Development only. Safe to run twice: it skips the practice if a thread for
-- it already exists.

BEGIN;

WITH site AS (
  SELECT id, name FROM sites WHERE name = 'Sample Allergy & Asthma' AND active LIMIT 1
), who AS (
  SELECT
    (SELECT id FROM users WHERE email = 'caller@example.test')  AS caller,
    (SELECT id FROM users WHERE email = 'rep@example.test')     AS rep,
    (SELECT id FROM users WHERE email = 'manager@example.test') AS mgr
), conv AS (
  INSERT INTO conversations (kind, site_id, title, created_by, created_at, last_message_at)
  SELECT 'site', site.id, site.name, who.caller,
         now() - interval '2 days', now() - interval '40 minutes'
    FROM site, who
   WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.site_id = site.id)
  RETURNING id
), people AS (
  INSERT INTO conversation_people (conversation_id, user_id, added_by, added_at)
  SELECT conv.id, u, who.caller, now() - interval '2 days'
    FROM conv, who, LATERAL (VALUES (who.caller), (who.rep), (who.mgr)) AS t(u)
  RETURNING 1
)
INSERT INTO messages (conversation_id, user_id, body, created_at)
SELECT conv.id, m.u, m.body, now() - m.ago
  FROM conv, who, LATERAL (VALUES
    (who.caller,
     'Rang them twice this week. Front desk will not give me a name for who handles referrals — "put it in writing". Worth a walk-in rather than a third call.',
     interval '2 days'),
    (who.rep,
     'I am past there Tuesday, I will put my head in. Anything I should ask for by name?',
     interval '1 day 20 hours'),
    (who.caller,
     'Nothing confirmed. Three of their IG prescribers already split their business, mostly to Rival Echo — so the question is where those scripts actually go, not whether they write them.',
     interval '1 day 18 hours'),
    (who.mgr,
     'Agreed, leave it with the rep. If you get a coordinator name out of it, put it in the debrief and the call queue will stop surfacing them.',
     interval '1 day'),
    (who.rep,
     'Outside now. Will write it up after.',
     interval '40 minutes')
  ) AS m(u, body, ago);

COMMIT;

SELECT c.id, c.title, count(m.id) AS messages
  FROM conversations c LEFT JOIN messages m ON m.conversation_id = c.id
 GROUP BY 1, 2 ORDER BY 1;
