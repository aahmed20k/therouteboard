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

-- The sample company's lines, in plain words. Only rows still carrying the
-- starter names are touched.
UPDATE therapies t SET name = v.name, label = v.label, abbr = v.abbr,
       aliases = v.aliases::jsonb, markers = v.markers::jsonb
  FROM (VALUES
    ('ig', 'Immunoglobulin (IVIG / SCIG)', 'Immunology', 'immunology', 'immuno',
     '["immunoglobulin","ivig","scig","immuneglobulin"]',
     '["HEMATOL","ONCOL","NEUROL","RHEUMATOL","ALLERG","IMMUNOL","INFECTIOUS","DERMATOL","NEUROMUSCULAR","CHILD NEUROLOGY"]'),
    ('antiinf', 'Anti-inflammatory biologics', 'Anti-inflammatory', 'anti-inflammatory', 'anti-inf',
     '["antiinflammatory","antiinflam","inflammatory"]',
     '["RHEUMATOL","GASTRO","DERMATOL"]'),
    ('tpn', 'TPN and enteral nutrition', 'Nutrition', 'nutrition', 'nutrition',
     '["parenteralnutrition","nutrition","enteral"]',
     '["GASTRO","SURGERY","COLON","CRITICAL CARE","NUTRITION","ONCOL"]'),
    ('abx', 'IV antibiotics (OPAT)', 'Anti-infectives', 'anti-infective', 'anti-infect',
     '["antiinfective","antiinfectives","antiinfect","antimicrobial","antifungal","antibiotics","antibiotic","opat","infectiousdisease"]',
     '["INFECTIOUS","ORTHOP","SURGERY"]'),
    ('asthma', 'Asthma and allergy biologics', 'Asthma and allergy', 'asthma and allergy', 'asthma',
     '["asthma","allergy"]',
     '["ALLERG","IMMUNOL","PULMON"]'),
    ('pulm', 'Pulmonology', 'Pulmonology', 'pulmonology', 'pulm',
     '["pulmonology","pulmonary"]',
     '["PULMON","CRITICAL CARE","SLEEP"]'),
    ('alpha1', 'Alpha-1 antitrypsin', 'Alpha-1', 'Alpha-1', 'Alpha-1',
     '["alphaone","alpha1","alpha"]',
     '["PULMON","HEPATOL"]'),
    ('neuro', 'Neurology infusions', 'Neurology', 'neurology', 'neuro',
     '["neurology"]',
     '["NEUROL","NEUROMUSCULAR","CHILD NEUROLOGY"]')
  ) AS v(code, old_name, name, label, abbr, aliases, markers)
 WHERE t.code = v.code AND t.name = v.old_name;

INSERT INTO settings (key, value) VALUES
  ('labels', '{
     "office":   {"one": "office",       "many": "offices"},
     "contact":  {"one": "contact",      "many": "contacts"},
     "referral": {"one": "referral",     "many": "referrals"},
     "product":  {"one": "product line", "many": "product lines"}
   }'),
  ('timezone', '{"zone": null}'),
  ('competitors', '{
     "names": ["Rival Alpha", "Rival Bravo", "Rival Charlie", "Rival Delta", "Rival Echo",
               "Rival Foxtrot", "Rival Golf", "Rival Hotel", "Rival India", "Rival Juliet",
               "Rival Kilo", "Rival Lima", "Rival Mike", "Rival November", "Rival Oscar"],
     "words": ["INFUSION", "PHARMAC", "HOME CARE", "HOMECARE", "SPECIALTY RX"],
     "hospital_words": ["HOSPITAL", "MEDICAL CENTER", "HEALTH SYSTEM", "REGIONAL MEDICAL",
                        "CHILDREN''S", "CHILDRENS", "VAMC", "CLINIC FOUNDATION"]
   }'),
  ('support', '{"name": "Olive Owner", "role": "Owner, Acme Field Services", "tel": "555-0100"}'),
  ('debrief', '{}'),
  ('import_mapping', '{}')
ON CONFLICT (key) DO NOTHING;
