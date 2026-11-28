# Generalisation notes

Working log for turning a single-business field-sales app into a generic
product. Stage 1 removes the original business. Stage 2 turns the
business-specific parts into settings. Multi-company accounts, sign-up and
billing are out of scope until decided.

## Local setup

- Postgres 16, local only, on 127.0.0.1:5433 (the suites hardcode that port).
  Made-up data only. No hosted database, nothing deployed.
- `.env` (gitignored): `DATABASE_URL=postgres://postgres@localhost:5433/routeboard`,
  a session secret, and locally generated VAPID keys so the push suites run.
- Playwright installed with `--no-save` at the version matching the browser
  build on the machine. Still not a declared dependency.

## Decisions

- **History.** Treated as a new app: work is on branch `generic`, an orphan
  branch with no shared history. `main` is untouched. Making `generic` the
  default (or force-pushing it over `main`) is the owner's call.
- **Migrations squashed.** `001_baseline.sql` is the schema exactly as the old
  history left it (checked with a pg_dump diff: identical apart from one column
  comment). The points and notes add-ons keep their own files (`002`, `003`)
  so either can still be removed on its own. `004_defaults.sql` holds settings
  and starter data with `ON CONFLICT DO NOTHING`, so it never overwrites edits.
- **Sample company.** "Acme Field Services", 100 Example Way, Fairfield OH
  45014. Real towns and ZIPs are kept in fixtures because zones and geocoding
  are derived from the ZIP; streets, practices, people and phone numbers are
  made up.
- **Fake names.** Competitors are "Rival Alpha" through "Rival Oscar";
  hospitals are "Example Health System" / "Example Medical Center"; practices
  are "Sample ...". Product names are "Product W/X/Y/Z".
- **Test emails** moved to `@example.test`.
- **Hosting files** renamed to `fieldroutes-app` / `fieldroutes-db` and marked
  unused.
- **Deleted:** the design folder, screenshot files and their script, a stray
  text file, `.DS_Store`, the two release-notes files, the flow spec, a
  read-only production report script, and a test block that only ran against
  the original business's own spreadsheet.

## Fixed along the way

- `test/people-change.sh` failed on a clean run before any change: it expected
  the leaver account to be called "Pat Leaver" but the seed makes "Lee
  Leaver" first. It now reads the name from the database.

## Test runs

- Before any change: 5554 passed, 30 failed (29 were push suites with no VAPID
  keys locally, 1 was the people-change bug above).
- End of stage 1: 5644 passed, 4 failed in the full run; all four fixed and
  re-run green (two isolation checks tripped on the baseline header naming the
  add-ons, one assertion on the old base latitude, and the people-change bug).

## Stage 2 decisions

- **Where settings live.** One account per install (no multi-company yet).
  Everything is in the `settings` table plus the `therapies` table (product
  lines; the table name is historical). `src/account.js` loads them at boot
  and after every save into small pure registries (`terms.js`, `lines.js`,
  `orgs.js`, `zone.js`), so pure modules and the importer read them without a
  database. Every page loads `/api/account.js` before its own scripts.
- **Labels.** Defaults: office / contact / referral / product line. "Referral"
  stays the default conversion word because "lead" already means something in
  this app (an office marked worth a visit). Editable under Manage → Data →
  Words & debrief. Screen text and server messages were rewritten to use them
  (a script over every string literal, then reviewed); articles ("an office")
  are their own words so a change of word does not leave "a office".
- **Product lines and categories.** Lines are the categories; each line has
  a list of products. Name, sentence word, short form, import aliases,
  specialty markers, products, order, priority and on/off are all editable,
  lines can be added and removed (removed means switched off if anything is
  on it). The sample lines were renamed to plain words (Immunology,
  Nutrition, Anti-infectives…); internal codes (`ig`, `tpn`…) are unchanged.
  The "primary line" that the old IG columns meant is now the first active
  line.
- **Competitors** are a list of names, words that mark any competitor, and
  words that mark a hospital. Our own company name is never a competitor.
- **Debrief.** The answers stay fixed (stages, follow-ups and points act on
  them); their wording, the questions' wording and the four qualifying
  questions are editable; up to ten extra questions can be added, stored in
  `visits.debrief.extra` and acted on by nothing.
- **Call script, talk track, intro email** were already editable; their
  defaults are now neutral.
- **Company & routing:** company name and short name, home base, time zone
  (overrides `BUSINESS_TZ`), long-day mileage, who to ring for help (was
  hard-coded in help.js), and all three cluster settings.
- **Points:** rules were already editable; default labels neutralised.
- **Importer:** any spreadsheet. The screen shows which column feeds which
  field and lets you change it; only name and address are required; with no
  ID column an ID is made from name + address (stable across imports); a
  lettered ID is kept as written; the last mapping used is remembered.
- **Sample data:** `public/samples/acme-offices.csv` (made with
  `scripts/make-sample.js`), loadable with one click on the import screen.
  No ID in any fixture or sample passes the NPI check digit, so none can be a
  real NPI; the few hand-written NPIs in tests that did pass it were changed.
- **Pitch guidance** on the practice sheet (per who holds the business) is
  neutral text but not editable.

## Stage 2 skipped / not done

- The NPI registry check is still there (Manage → Data → Company & routing).
  It is now described as "US healthcare lists only"; it is harmless when IDs
  are not NPIs, but it is still a healthcare feature.
- The qualifying questions' stored columns are still called
  `qual_chair_wait`, `qual_in_house_drugs` and so on; only their wording moved.
- A few counts are pluralised with a trailing "s" rather than the account's
  plural word; fine for regular words, wrong for irregular ones.
- Code comments still talk about pharmacies and prescribers.

## Open / skipped

- `data/zip-county.json` only covers Ohio, Kentucky and Indiana, so zones
  (counties) only work there. ZIP centroids cover the whole US. Not fixed.
- Internal column names still say `n_ig` / `is_ig_relevant` (meaning "on the
  primary product line"). Renaming them is risky for little gain; not done.
- Comments throughout still say "the pharmacy", "prescriber" and so on. They
  are industry words, not the business's name. Screen wording is handled by
  the label set in stage 2.
