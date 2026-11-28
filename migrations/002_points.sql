-- Points for account execs and callers. A removable add-on.
--
-- Everything this feature stores lives in tables prefixed pts_, and that
-- prefix is the contract: deleting the feature is dropping these four tables
-- and nothing else. So there are no columns added to core tables, no triggers
-- on core tables, and no foreign key anywhere in the schema pointing from a
-- core table into one of these. The arrows all run one way — pts_ into core,
-- on delete cascade — which means core can be read, written and deleted from
-- exactly as it was before this file ran.
--
-- A note on what is NOT here. The spec this was built from asked for a
-- pts_referral_started table to record when a credited referral becomes a
-- started patient, "only if the referral record has no started status
-- already". It has one: 'started' is a core referral status in
-- src/referrals.js and the one ending worth having. So that table does not
-- exist and the rule reads the core field.
--
-- Additive and safe to run twice.

-- ------------------------------------------------------------- the rules ---
--
-- What each thing is worth. Seeded from src/points/rules.default.json on
-- first run and editable by a manager afterwards.
--
-- Editing a value changes what future events earn and never rewrites the
-- past. That is not a nicety: somebody's pay may already have been worked out
-- from last month's ledger, and a rules editor that retroactively restated it
-- would make the ledger useless as a record. The ledger stores the points as
-- they were awarded; this table only says what the next one is worth.
CREATE TABLE IF NOT EXISTS pts_rules (
  rule_key    text PRIMARY KEY,
  points      integer     NOT NULL DEFAULT 0,
  active      boolean     NOT NULL DEFAULT true,
  -- The most times this rule can pay in one business day, per person. Null
  -- means no cap. Stops a single long day, or a bad data import, turning into
  -- an unbounded score.
  daily_cap   integer,
  label       text,
  note        text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  integer     REFERENCES users(id) ON DELETE SET NULL
);

-- ------------------------------------------------------------ the ledger ---
--
-- Append-only. Every point anybody has ever been awarded is one row, and no
-- row is ever updated or deleted.
--
-- Corrections are new rows carrying reverses_id, which is what makes this
-- usable as the record behind a payment. If a referral is moved to another
-- practice, the credit is not quietly erased: a negative row appears saying
-- it was taken back, and both rows stay. Somebody asking in March why their
-- February number changed gets an answer instead of a shrug.
--
-- The unique key is what makes replay safe. recompute.js can be run as often
-- as you like and will never double-award: the same rule, for the same
-- person, off the same source row, is one ledger entry by construction.
-- source_type/source_id say what caused it ('visit', 42). A manual
-- adjustment has created_by set and a source_id of its own sequence value,
-- so two adjustments on one day do not collide.
CREATE TABLE IF NOT EXISTS pts_ledger (
  id           bigserial PRIMARY KEY,
  user_id      integer     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rule_key     text        NOT NULL,
  points       integer     NOT NULL,
  source_type  text        NOT NULL,
  source_id    bigint      NOT NULL,
  -- The business date the thing happened on, worked out in BUSINESS_TZ. Not
  -- the timestamp it was written: a visit finished at 7pm Eastern belongs to
  -- that day, and a server on UTC would file it under tomorrow.
  occurred_on  date        NOT NULL,
  note         text,
  -- Null for everything the rules awarded automatically; set to the manager
  -- who typed it for a manual adjustment. The difference matters when
  -- somebody audits the month.
  created_by   integer     REFERENCES users(id) ON DELETE SET NULL,
  reverses_id  bigint      REFERENCES pts_ledger(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS pts_ledger_once
  ON pts_ledger (user_id, rule_key, source_type, source_id);
CREATE INDEX IF NOT EXISTS pts_ledger_person_day
  ON pts_ledger (user_id, occurred_on);
CREATE INDEX IF NOT EXISTS pts_ledger_day
  ON pts_ledger (occurred_on);

-- -------------------------------------------------------- referral credit ---
--
-- Which exec was credited with each referral, and on what basis.
--
-- The attribution itself is not computed here. src/attribution.js already
-- works out the last touch at a practice inside the window and stores it on
-- the referral; this table records what the points module did with that
-- answer, including when it decided nobody could be credited and why. A
-- referral with no visit behind it earns nobody anything, and the reason is
-- written down rather than inferred from an absence.
--
-- Why this is worth a table of its own rather than a ledger note: a referral
-- can be moved to another practice, which invalidates the credit. Reversal
-- needs to find what was credited, for whom, off which referral.
CREATE TABLE IF NOT EXISTS pts_referral_credit (
  referral_id  integer     PRIMARY KEY REFERENCES referrals(id) ON DELETE CASCADE,
  user_id      integer     REFERENCES users(id) ON DELETE CASCADE,
  site_id      integer     REFERENCES sites(id) ON DELETE CASCADE,
  -- 'visit' when a verified visit inside the window earned it; null when
  -- nobody was credited, with the reason in declined_why.
  basis        text,
  visit_id     integer     REFERENCES visits(id) ON DELETE SET NULL,
  days_after   integer,
  declined_why text,
  credited_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pts_referral_credit_person
  ON pts_referral_credit (user_id);

-- ------------------------------------------------------------- the levels ---
--
-- Named bands with a perk attached. The perks are text and are granted by a
-- human; nothing in the app issues anything.
CREATE TABLE IF NOT EXISTS pts_levels (
  id         serial PRIMARY KEY,
  name       text    NOT NULL,
  min_points integer NOT NULL,
  perk_label text
);

CREATE UNIQUE INDEX IF NOT EXISTS pts_levels_floor ON pts_levels (min_points);
