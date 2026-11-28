-- Default settings and starter data.
--
-- Neutral values for a made-up company, so a new install works and demos
-- before anybody has filled anything in. Everything here is editable in the
-- app. ON CONFLICT DO NOTHING throughout: this never overwrites a value a
-- manager has changed, and re-running it puts back only what was deleted.

INSERT INTO settings (key, value) VALUES
  ('base', '{"name": "Acme Field Services", "short": "Acme", "addr": "100 Example Way", "city": "Fairfield", "state": "OH", "zip": "45014", "lat": 39.3330, "lng": -84.5560}'),
  ('scoring', '{"cat_factor": {"rival": 1.3, "unknown": 1.0, "hospital": 1.15, "practice": 0.85}, "tier_value": {"A": 100, "B": 40, "C": 10}, "size_weight": 0.03, "no_ig_factor": 0.25, "closed_factor": 1.2, "staleness_cap": 3, "declined_factor": 0.3, "winnable_weight": 0.6, "recent_referral_boost": 1.5}'),
  ('geofence', '{"verified_meters": 250}'),
  ('arrival', '{"ping_seconds": 30, "radius_meters": 150, "auto_detect_geo_sources": ["geocoded", "rep_confirmed", "manual"]}'),
  ('trail', '{"enabled": true, "retention_days": 30, "min_meters_between_pings": 60}'),
  ('map', '{"max_zoom": 19, "tile_url": null, "attribution": null}'),
  ('therapy_weights', '{}'),
  ('talk_track', '[{"title": "Open", "items": [{"text": "Introduce yourself and the company", "note": null}, {"text": "Ask who handles this here", "note": "The single most valuable thing to leave with is that name"}, {"text": "Confirm you are not interrupting — offer to come back", "note": "Most offices tolerate drop-ins mid-morning"}]}, {"title": "What we provide", "items": [{"text": "Our main products", "note": "PLACEHOLDER — list what you actually offer"}, {"text": "Anything we do not take", "note": "PLACEHOLDER"}]}, {"title": "How we are different", "items": [{"text": "What we do better than the alternatives", "note": "PLACEHOLDER — lead with one thing, not five"}, {"text": "You can reach a person on the phone", "note": "PLACEHOLDER — confirm hours and who answers"}]}, {"title": "How to work with us", "items": [{"text": "How to send something to us", "note": "PLACEHOLDER — confirm before quoting it"}, {"text": "What we need from them to start", "note": "PLACEHOLDER"}, {"text": "Who they hear from and when", "note": "PLACEHOLDER"}]}, {"title": "Business information", "items": [{"text": "Address and service area", "note": "PLACEHOLDER"}, {"text": "Hours and after-hours contact", "note": "PLACEHOLDER"}]}, {"title": "The ask", "items": [{"text": "Ask to be considered next time", "note": "Ask plainly. A visit with no ask is a social call."}, {"text": "Agree a specific next step and date", "note": "Goes straight into the debrief as the next action"}, {"text": "Leave a one-page card with contact details", "note": "PLACEHOLDER"}]}, {"title": "Product line A", "items": [{"text": "Ask what they use today", "note": null}, {"text": "Ask what would make them switch", "note": "PLACEHOLDER"}], "therapy": "ig"}, {"title": "Product line B", "items": [{"text": "Ask who decides on this line", "note": null}, {"text": "What we can commit to", "note": "PLACEHOLDER"}], "therapy": "abx"}, {"title": "Product line C", "items": [{"text": "Ask who manages it day to day", "note": null}, {"text": "How fast we turn a change round", "note": "PLACEHOLDER"}], "therapy": "tpn"}, {"title": "Product line D", "items": [{"text": "Ask whether they do this in-house today", "note": "The opening is overflow, not replacement"}], "therapy": "antiinf"}, {"title": "Product line E", "items": [{"text": "Ask where this is handled now", "note": null}, {"text": "Who chases the paperwork", "note": "PLACEHOLDER"}], "therapy": "asthma"}]'),
  ('calling', '{"stale_days": 180, "horizon_days": 21, "cooldown_days": 3}'),
  ('call_track', '{"asks": {"days": "Which days is the doctor usually in?", "name": "Is the practice still going by the name we have on file?", "phone": "Is this the best number, or is there a direct line?", "policy": "Do you take drop-ins, or is it appointment only?", "window": "And what''s a good time of day — mornings, or after lunch?", "contact": "Who should our rep ask for when they stop by — is that you?"}, "avoid": [{"note": "A weak opener. It hands over a reason to hang up before you''ve given one to stay.", "text": "\"Did I catch you at a bad time?\""}, {"note": "Not a name, not an initial. The app will refuse a note with a date of birth or a record number in it.", "text": "Anything about a patient"}, {"note": "Turnaround times, prices, how fast something starts. Say: I don''t want to give you a number I''d have to take back — let me find out and our rep will bring it.", "text": "A number nobody has confirmed"}, {"note": "A caller who starts describing the service has stopped collecting information. The pitch belongs at the door, with the rep.", "text": "Selling"}], "close": {"unknown": "That''s all I needed — thank you. Is it okay if one of our reps stops in sometime, or would you rather we scheduled it?", "walk_in": "That''s all I needed — thank you. One of our reps is out that way most weeks. Would it be okay if they stopped in and left our information with you?", "appointment": "Appointment only — got it. Could I set up five minutes? Our rep can come to you, whatever day works."}, "opener": "Hi, this is [NAME] with [COMPANY]. I''m calling the offices we work with to find out who handles this for you — is that you, or is there someone else I should ask for?", "ask_note": "Ask only what''s still missing, in this order — least intrusive first, so a call that gets cut short has still picked up the easy ones. The contact name is the whole call: it''s usually the person who decides, not the person who answers the phone.", "branches": {"refused": "Understood — I''ll take you off our list. Thanks for your time. (Mark it here right away: it stops the redial, and it stops a rep being sent to a door that already said no.)", "callback": "Sure — when''s better? Tuesday morning, or is the afternoon easier? (Get a time, not a day. \"Next week\" is a call you''ll make three times.)", "no_answer": "Nothing to say. Three unanswered calls and the app stops offering this practice and flags it for a visit instead — a fourth is how a caller becomes the person a practice avoids.", "voicemail": "Hi, this is [NAME] at [COMPANY], PLACEHOLDER — that''s the number. I''m trying to find out who looks after this at your office so we reach the right person. If someone could call me back with a name, that''s all I need. Thanks — [NAME], PLACEHOLDER — the number again.", "gatekeeper": "No problem — I''m not asking for their time. I just need a name for whoever handles this, so we reach the right person. Who would that be?", "wrong_number": "Sorry to bother you — do you happen to know if they moved?"}, "opener_note": "Say who you are, where you''re calling from, and why. Then stop talking."}'),
  ('routing', '{"long_day_miles": 120}')
ON CONFLICT (key) DO NOTHING;

INSERT INTO cluster_settings (id, radius_mi, max_sites, merge_mi) VALUES (1, 2.5, 12, 5)
ON CONFLICT (id) DO NOTHING;

INSERT INTO conversations (kind, title)
SELECT 'room', 'Everyone'
WHERE NOT EXISTS (SELECT 1 FROM conversations WHERE kind = 'room');

-- Product lines. Codes are internal keys; names and weights are editable.
INSERT INTO therapies (code, name, weight, markers, active, sort_order) VALUES
  ('ig', 'Immunoglobulin (IVIG / SCIG)', 1.0, '["IMMUNOL", "ALLERG", "NEUROL", "NEUROMUSCULAR", "HEMATOL", "RHEUMATOL", "CHILD NEUROLOGY"]', TRUE, 10),
  ('antiinf', 'Anti-inflammatory biologics', 1.0, '["RHEUMATOL", "GASTRO", "DERMATOL", "INTERNAL MEDICINE"]', TRUE, 20),
  ('tpn', 'TPN and enteral nutrition', 1.0, '["GASTRO", "SURGERY", "COLON", "CRITICAL CARE", "NUTRITION"]', TRUE, 30),
  ('abx', 'IV antibiotics (OPAT)', 1.0, '["INFECTIOUS", "ORTHOP", "SURGERY", "INTERNAL MEDICINE"]', TRUE, 40),
  ('asthma', 'Asthma and allergy biologics', 1.0, '["ALLERG", "IMMUNOL", "PULMON"]', TRUE, 50),
  ('pulm', 'Pulmonology', 1.0, '["PULMON", "CRITICAL CARE", "SLEEP"]', TRUE, 60),
  ('alpha1', 'Alpha-1 antitrypsin', 1.0, '["PULMON", "HEPATOL"]', TRUE, 70),
  ('neuro', 'Neurology infusions', 1.0, '["NEUROL", "NEUROMUSCULAR", "CHILD NEUROLOGY"]', TRUE, 80)
ON CONFLICT (code) DO NOTHING;

INSERT INTO cheat_sheets (therapy)
SELECT code FROM therapies
ON CONFLICT (therapy) DO NOTHING;
