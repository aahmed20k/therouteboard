# Route Board

Route planning and visit accountability for teams whose reps visit offices in
person.

A manager plans each rep's day by cluster. Callers phone offices ahead of a
visit to find out who to ask for and when to come. Reps follow the route on
their phone, check in on arrival (the location is checked against the office
address), and fill in a short debrief. Intake logs the leads that come in and
credits them back to the visits and calls that came before.

Everything is server-side and multi-user: when a rep logs a visit at 2pm, the
manager sees it at 2:01.

## Roles

| Role | Can do |
|---|---|
| **manager** | Everything: plan and assign routes and call lists, set up rotations, edit offices, import lists, manage people and settings, see all activity. |
| **rep** | Their own route, check in and debrief, add contacts, browse offices. |
| **caller** | Work the call list, log calls, record what an office says about itself. |
| **intake** | Log incoming leads and look up contacts. |
| **owner** | Read-only: dashboard, review and visit log. |

Each role lands on its own page and the server enforces what it can do; the
permission table is in `src/auth.js`.

## How a day works

**Zones and clusters.** Offices are grouped into zones (by county) and, inside
those, clusters: the handful you would park once for. Days are packed a whole
cluster at a time, nearest cluster next. The cluster radius, size cap and merge
distance are settings.

**Rotations.** A cycle is a few weeks of working days that repeats ("Sam has
the north end every other Tuesday"). What repeats is the geography; which
offices inside it get visited is picked fresh each cycle from whoever is due.

**The priority score** decides what goes on a day. It is a transparent formula,
not a model, so a rep can argue with it:

```
score = tier value × staleness × modifiers
```

The modifiers are size (how many contacts there are to win), who currently
holds the business (a competitor, a hospital, the office itself, nobody known),
and fit (whether the office's contacts are on your product lines). The weights
live in the `settings` table and can be changed without a redeploy.

**A stop is a lifecycle, not a button.**

```
route  ->  en route  ->  arrived  ->  at the office  ->  debrief  ->  next stop
           live ETA      geofence     cheat sheet        a few taps
                         or "I'm
                          here"
```

Arrival fires on its own within 150 m of an office with real coordinates. At an
office that only has a ZIP centroid the rep taps **I'm here**, and their GPS fix
becomes that office's location, so it corrects itself after one visit.

**The geofence is real.** The browser reports coordinates; the server works out
the distance. A check-in with no location is logged and flagged unverified,
never silently passed.

**Follow-ups.** One list of what anybody owes anybody else: call-backs
promised, visits an office booked, revisit dates, leads to chase, addresses to
fix, and anything that has stopped moving. Derived from the rows that already
exist, so an item leaves the list the moment the work is logged
(`src/followups.js`).

**Location is foreground-only.** GPS is read while the route screen is open.
A short breadcrumb trail is kept while a day is open and deleted after 30 days
(`settings.trail.retention_days`). Tell whoever you hire before their first day.

## Making it yours

Nothing about a particular business is built in. A manager sets it under
**Manage → Data**:

| Section | What it holds |
|---|---|
| **Words & debrief** | What the app calls the places reps visit, the people there, what you hope they send you and what you sell ("office", "contact", "referral", "product line" out of the box). The wording of every debrief answer and the four qualifying questions, and up to ten questions of your own. |
| **Product lines** | Your lines: name, short forms, the other names an import might use, which specialties buy each, the products on it, its priority, and whether you still sell it. |
| **Cheat sheets** | One per product line, shown to a rep at an office that buys that line. |
| **Phone script** | What a caller says, question by question. |
| **Competitors** | Who you are up against, by name and by words in a name, and the words that mark a hospital or health system. |
| **Company & routing** | Company name, home base, time zone, what counts as a long day, who to ring for help, how offices are grouped into clusters, and healthcare mode. |
| **Points** (add-on) | What each kind of work earns, edited in the rules editor. |

The words reach every screen through `/api/account.js`, which each page loads
before its own scripts, and the server's own messages through `src/terms.js`.

**Importing your list.** Any spreadsheet works. The import screen guesses which
column is which and shows its guess; change any of them and check again. Only a
name and a street address are required; a list with no ID column gets IDs made
from the name and address, the same each time, so a re-import updates rather
than duplicates. The columns you settle on are remembered for next time.

**Sample data.** A fresh install starts with a made-up company, Acme Field
Services, and its product lines. On the import screen, **Try the sample one**
loads `public/samples/acme-offices.csv`: about a hundred made-up offices and
four hundred contacts around Cincinnati and Dayton. Every name, street, phone
number and ID in it is invented (no ID passes the NPI check digit, so none can
be a real NPI). `node scripts/make-sample.js` rebuilds it.

## No patient data

The schema has no column for a patient, and `src/nophi.js` refuses free-text
notes that contain a social security number, a date of birth or a medical
record number. It is a soft guard, not a compliance control: it catches the
unmistakable shapes and says why, and it deliberately lets phone numbers, visit
dates and IDs through. Keep it that way if you work with clinics.

## Running it locally

Needs Node 20+ and a Postgres you can reach. Use a local database.

```bash
npm install
cp .env.example .env          # set DATABASE_URL and SESSION_SECRET
npm run migrate
npm start                     # http://localhost:3000
node scripts/add-user.js you@example.com "Your Name" manager "a-long-password"
```

Generate a session secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

A fresh database starts with neutral defaults for a made-up company (Acme
Field Services). See *Making it yours* below.

## Importing a list

Manage → Data → pick a spreadsheet → **Check the file**. You see how its
columns were read, how many offices and contacts are new versus updates, and
any warnings before anything is written. Then **Import**.

Rows are contacts; offices are addresses. Rows group by a normalised street
address, so `100 E Main St`, `100 EAST MAIN STREET` and `100 E. Main St.,
Suite 200` are one office. Re-importing matches on that address and updates
rather than re-creating, so everything attached to an office survives. Hand
edits (tier, cadence, a confirmed name, corrected coordinates) are kept unless
you untick "keep my hand edits".

## Optional add-ons

Two add-ons are built to be removed cleanly. Each keeps its tables behind a
prefix and its code in one folder.

- **Points** (`src/points/`, `pts_` tables, `migrations/002_points.sql`) scores
  verified field activity for reps and callers. Set `POINTS_ENABLED=0` to keep
  it out. Removal steps: `src/points/REMOVAL.md`.
- **Notes** (`src/notes/`, `nte_` tables, `migrations/003_notes.sql`) lets a
  manager click anything on a screen and leave feedback. Set `NOTES_ENABLED=0`
  to keep it out. Removal steps: `src/notes/REMOVAL.md`.

## Tests

The suites need a local database, a running server and a contact list to work
against. The list is synthetic and generated.

```bash
npm run migrate
npm start &                   # the seed imports over HTTP, so this comes first
npm run seed                  # synthetic list + the test accounts
npm test                      # everything (about half an hour)
```

The suites expect Postgres on `127.0.0.1:5433`. The synthetic list is a list
of clinicians, so `npm run seed` swaps the sample product lines for the
clinician-flavoured set the suites are written against
(`test/helpers/test-lines.js`); unit suites load the same set themselves.
No ID in any fixture passes the NPI check digit, so none can be a real NPI. The browser suites need
Playwright, which is deliberately not a declared dependency. Install it only
where you run the tests:

```bash
npm i -D playwright && npx playwright install chromium
```

**Reset between full runs.** One suite exercises the manager's "reset data"
feature and really does wipe the offices, so the database is empty when the
run finishes. `scripts/clean-reset.sh` resets and reseeds in one go.

Push notification suites need VAPID keys in `.env`: run `npm run push:keys`
once and paste the output in.

## Migrations

```
001_baseline.sql   the schema
002_points.sql     the points add-on
003_notes.sql      the notes add-on
004_defaults.sql   default settings and starter data (never overwrites edits)
005_account_settings.sql   words, time zone, competitors, help contact, debrief
                   wording, import mapping; richer product lines
006_healthcare_mode.sql    healthcare mode, off
```

New changes go in new numbered files. `npm run migrate` applies what has not
run yet.

## Layout

```
migrations/      schema, add-ons and defaults
src/
  server.js      express app, sessions, CSP, page routing
  db.js          pg pool, query helpers, transactions, settings
  auth.js        passwords, invites, the role permission table
  routes/        HTTP endpoints, one file per area
  importer.js    spreadsheet parsing and rollups (pure)
  normalize.js   address normalisation, who holds the business
  scoring.js     the priority score and drive-time model (pure)
  clusters.js    grouping offices into clusters (pure)
  clustering.js  storing clusters and keeping their ids stable
  rotation.js    rotation arithmetic (pure)
  schedule.js    building routes weeks ahead
  followups.js   the follow-up list
  nophi.js       the no-patient-details guard
  account.js     loads the account's settings into the registries below
  terms.js       the words the app uses (office, contact, referral, product)
  lines.js       product lines
  orgs.js        competitors and hospitals, by name
  zone.js        the time zone
  debriefwords.js  the debrief's wording and extra questions
  points/        the points add-on
  notes/         the notes add-on
public/          plain HTML, CSS and JS; Leaflet for maps
scripts/         migrate, seed, import, add a user, generate push keys
test/            unit, integration and browser suites; run-all.sh runs them
data/            ZIP centroids and ZIP-to-county lookup (whole US; see data/README.md)
```

See DEPLOY.md for hosting.
