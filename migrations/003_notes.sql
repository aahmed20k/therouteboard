-- Notes on the app itself. A removable add-on.
--
-- Somewhere for a manager to click a thing on a screen and say what is wrong
-- with it, so that the feedback arrives as "this label on this page" rather
-- than as a sentence typed from memory an hour later.
--
-- Same contract as the points add-on: everything lives in tables prefixed
-- nte_, nothing is added to a core table, no core table points into these,
-- and src/notes/REMOVAL.md lists every line outside the feature's folders.
--
-- Additive and safe to run twice.

CREATE TABLE IF NOT EXISTS nte_notes (
  id          serial PRIMARY KEY,
  -- Where it was written. The path only: no query string, because a note
  -- about the Points tab should not read as being about ?view=points&id=4.
  page        text    NOT NULL,
  -- How to find the thing again. A CSS selector built from ids and classes
  -- where they exist, and nth-child where they do not. Advisory: the markup
  -- moves, and a selector that no longer matches is still a useful record of
  -- what was meant, because label carries the words that were on screen.
  selector    text,
  -- What the element actually said, trimmed. This is the part that survives
  -- a redesign, and in practice it is what makes a note findable at all.
  label       text,
  note        text    NOT NULL,
  -- Width in CSS pixels. "The button is off the edge" means nothing without
  -- it, and the answer is almost always that it was written on a phone.
  viewport    integer,
  status      text    NOT NULL DEFAULT 'open',
  created_by  integer REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  done_at     timestamptz,
  done_by     integer REFERENCES users(id) ON DELETE SET NULL
);

ALTER TABLE nte_notes DROP CONSTRAINT IF EXISTS nte_notes_status_check;
ALTER TABLE nte_notes ADD CONSTRAINT nte_notes_status_check
  CHECK (status IN ('open', 'done'));

CREATE INDEX IF NOT EXISTS nte_notes_open_idx ON nte_notes (created_at DESC)
  WHERE status = 'open';
CREATE INDEX IF NOT EXISTS nte_notes_page_idx ON nte_notes (page);
