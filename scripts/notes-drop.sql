-- Remove the notes add-on from the database.
-- Destructive: this throws away every note anybody wrote. Dump first if
-- they still matter — pg_dump "$DATABASE_URL" -t 'nte_*' > notes-backup.sql
DROP TABLE IF EXISTS nte_notes;
