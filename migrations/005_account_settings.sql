-- Everything about a particular business, as data a manager can edit.
--
-- Product lines grow the words the screens use for them (a full name, a
-- word for sentences, a short form for table cells), the other spellings an
-- import might use for them, and the products sold on each. The rest are
-- settings rows: the words the app uses for the places, people and wins it
-- tracks; the time zone; competitors; who to ring for help; the debrief's
-- wording; and the column mapping the importer last used.
--
-- Safe to run twice, and it never overwrites a value somebody has edited.

ALTER TABLE therapies ADD COLUMN IF NOT EXISTS label    TEXT;
ALTER TABLE therapies ADD COLUMN IF NOT EXISTS abbr     TEXT;
ALTER TABLE therapies ADD COLUMN IF NOT EXISTS aliases  JSONB NOT NULL DEFAULT '[]';
ALTER TABLE therapies ADD COLUMN IF NOT EXISTS products JSONB NOT NULL DEFAULT '[]';

-- The sample company's lines get their words and import spellings. Only rows
-- still carrying the starter names are touched.
UPDATE therapies t SET label = v.label, abbr = v.abbr, aliases = v.aliases::jsonb
  FROM (VALUES
    ('print', 'Printers and copiers', 'printing', 'print', '["printing","printers","copiers","copier","print"]'),
    ('furniture', 'Office furniture', 'furniture', 'furniture', '["furniture","seating","desks"]'),
    ('breakroom', 'Break room', 'break room', 'break room', '["breakroom","coffee","pantry"]'),
    ('cleaning', 'Cleaning and janitorial', 'cleaning', 'cleaning', '["cleaning","janitorial","sanitation"]'),
    ('safety', 'Safety and first aid', 'safety', 'safety', '["safety","firstaid","ppe"]')
  ) AS v(code, old_name, label, abbr, aliases)
 WHERE t.code = v.code AND t.name = v.old_name;

INSERT INTO settings (key, value) VALUES
  ('labels', '{
     "office":   {"one": "office",       "many": "offices"},
     "contact":  {"one": "contact",      "many": "contacts"},
     "referral": {"one": "lead",         "many": "leads"},
     "product":  {"one": "product line", "many": "product lines"}
   }'),
  ('timezone', '{"zone": null}'),
  ('competitors', '{
     "names": ["Rival Alpha", "Rival Bravo", "Rival Charlie", "Rival Delta", "Rival Echo",
               "Rival Foxtrot", "Rival Golf", "Rival Hotel", "Rival India", "Rival Juliet",
               "Rival Kilo", "Rival Lima", "Rival Mike", "Rival November", "Rival Oscar"],
     "words": [],
     "hospital_words": ["HOSPITAL", "MEDICAL CENTER", "HEALTH SYSTEM", "REGIONAL MEDICAL",
                        "CHILDREN''S", "CHILDRENS", "VAMC", "CLINIC FOUNDATION"]
   }'),
  ('support', '{"name": "Olive Owner", "role": "Owner, Acme Field Services", "tel": "555-0100"}'),
  ('debrief', '{}'),
  ('import_mapping', '{}')
ON CONFLICT (key) DO NOTHING;
