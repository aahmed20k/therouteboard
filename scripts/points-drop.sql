-- Remove every trace of the points add-on from the database.
--
-- This is destructive and deliberately so: it throws away the ledger, which
-- is the record behind anything anybody was paid. Take a dump first if the
-- figures might ever be asked about again.
--
--   pg_dump "$DATABASE_URL" -t 'pts_*' > points-backup.sql
--   psql "$DATABASE_URL" -f scripts/points-drop.sql
--
-- Nothing in core refers to these tables, so there is no order to respect
-- and nothing else to put back afterwards. That is the whole point of the
-- pts_ prefix: the feature's entire footprint in the schema is four tables
-- whose names all start the same way, and no core table has a column, a
-- constraint or a trigger that knows they exist.
--
-- The settings row is left alone on purpose. It is one key in a table full
-- of keys, it is harmless, and deleting it would mean this script knowing
-- about the shape of core's settings table.

DROP TABLE IF EXISTS pts_referral_credit;
DROP TABLE IF EXISTS pts_ledger;
DROP TABLE IF EXISTS pts_rules;
DROP TABLE IF EXISTS pts_levels;
