-- Healthcare mode: off unless the account works with clinics.
--
-- When on, Manage shows the check of contacts' addresses against the public
-- NPI registry, which only means something when the IDs on the list are
-- NPIs. The no-patient-details guard on notes is on either way.

INSERT INTO settings (key, value) VALUES ('healthcare', '{"on": false}')
ON CONFLICT (key) DO NOTHING;
