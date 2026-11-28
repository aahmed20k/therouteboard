# Removing the points add-on

This feature was built to be deleted. Everything below is the complete list
of what it touched, and the steps to put the repo back.

`test/points/isolation.test.js` checks this list is still true: it fails if
any file outside the allowed set mentions `points` or `pts_`. If you add
something and forget to write it down here, that test tells you.

---

## Why it was built this way

It credits a named person with a referral, which the rest of the app
deliberately will not do — see the note at the top of `src/attribution.js`.
That decision was taken on 19 November 2026 on the basis that the account
execs are **W-2 employees**, which brings it under the Anti-Kickback
Statute's bona fide employee exception (42 U.S.C. § 1320a-7b(b)(3)(B), safe
harbour at 42 C.F.R. § 1001.952(i)).

That basis is a fact about how people are employed, not about this code. If
the execs ever become contractors, or the business takes on anything that
puts it inside EKRA (18 U.S.C. § 220, whose employee exception is narrower
and bars paying per referral), the four referral rules have to come off
before anything else does. They can be switched off individually in the
rules editor without removing the feature:

- `referral_received`
- `referral_started`
- `first_referral_site`
- `site_reactivated`

Switching those off leaves a working activity and adherence system. That is
the smaller undo, and it is the one to reach for first.

---

## Switching it off without removing it

Set `POINTS_ENABLED=0`, or set `on: false` in the `points` settings
row. Either one means: no listeners attached, `/api/points/*` answers 404
like any unknown path, no script or stylesheet served, no UI anywhere.

Nothing is deleted. Turning it back on picks up where it left off.

---

## What this feature added outside its own folders

Its own folders are `src/points/`, `public/js/points.js`,
`public/css/points.css`, `test/points/`, plus
`migrations/002_points.sql`, `scripts/points-drop.sql` and
`scripts/seed-points-demo.sql`. Everything in them goes.

Outside them, it added:

### One mount line — `src/server.js`

```js
require('./points').mount(app).then(...)
```

Delete it. It sits just after `app.use('/api', api)`.

### Event emits — core announcing what happened

Core announces; nothing in core knows who listens. These are generic domain
events and **can stay**: with no listener, `emit` is one function call that
does nothing. Delete them only if you want the repo spotless.

| file | event |
|---|---|
| `src/routes/encounter.js` | `visit.completed`, `plan.closed` |
| `src/routes/api.js` | `stop.skipped`, `plan.closed`, `contact.saved`, `referral.logged`, `referral.updated` |
| `src/routes/calls.js` | `appointment.booked`, `appointment.confirmed` |

### One comment — `src/attribution.js`

The note at the top of that file states the rule this feature is the
exception to, and points here. It is a comment, not a dependency, but leaving
it after the feature is gone means a file that refers to code that no longer
exists. Put the paragraph back to the plain rule: no payout figure, no
ranking by referral count, and a conversation with a healthcare attorney
before it ever becomes a feature again.

### Slot renders — eight lines in core page scripts

| file | line |
|---|---|
| `public/js/route.js` | `RB.ext.into('ext-route-header', 'route.header', …)` and `RB.ext.run('debrief.points', …)` in the debrief |
| `public/js/dashboard.js` | `RB.ext.into('ext-dashboard-sections', 'dashboard.sections', …)` |
| `public/js/manage.js` | `RB.ext.into('ext-manage-tabs', 'manage.tabs', …)` and `RB.ext.into('ext-map-layers', 'map.layers', …)` |
| `public/js/calls.js` | `RB.ext.into('ext-calls-header', 'calls.header', …)` |
| `public/js/intake.js` | `RB.ext.into('ext-intake-credit', 'intake.credit', …)` and `RB.ext.run('intake.credit.paint', …)` on the log-a-referral form |

And the empty elements they render into, in `public/route.html`,
`public/dashboard.html`, `public/manage.html`, `public/map.html` and
`public/calls.html` — plus `#ext-intake-credit`, which the intake form's own
script renders.

These **can stay** too. With nothing registered a slot renders an empty
string and the element stays hidden.

---

## What stays whatever happens

Three pieces of generic plumbing. None of them mentions points, none of them
does anything on its own, and all three are useful to whatever comes next.

| file | what it is |
|---|---|
| `src/events.js` | a domain event bus — an `EventEmitter` that swallows listener errors so an add-on cannot break a request |
| `RB.ext` in `public/js/common.js` | named slots a page can offer and anything can render into |
| `assets.extra()` in `src/assets.js` | lets an optional module put a `<script>` or `<link>` on every page without any page naming it |

`src/planned.js` gained `closeIfDone()`, which answers "is this route
finished" from core's own tables. Core-shaped and worth keeping.

---

## The steps

1. **Back up the ledger if the figures will ever be asked about.**
   `pg_dump "$DATABASE_URL" -t 'pts_*' > points-backup.sql`
2. Delete `src/points/`, `public/js/points.js`, `public/css/points.css`,
   `test/points/`, `scripts/seed-points-demo.sql`.
3. Delete the mount line in `src/server.js`, and put the comment at the top
   of `src/attribution.js` back to the plain rule.
4. Remove `points` from `test/run-all.sh`.
5. `psql "$DATABASE_URL" -f scripts/points-drop.sql`, then delete that file
   and `migrations/002_points.sql`.
6. Remove `POINTS_ENABLED` from the environment wherever it is set.
7. Delete the "Points (optional)" section from `README.md`.
8. Run `bash test/run-all.sh`. It must be green.

Step 8 is the test. `test/points/removal-rehearsal.sh` does all of this
against a scratch copy and runs the core suite, so you can find out whether
the removal works without doing it.

---

## What it leaves behind

After step 8, nothing — no table, no column on a core table, no constraint,
no trigger, no reference from core to anything that was here. The four slot
elements and the event emits, if you left them, are inert.

One thing survives on purpose: the `points` row in `settings`. It is one key
in a table full of keys and removing it would mean this script knowing the
shape of core's settings.
