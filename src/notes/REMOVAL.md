# Removing the notes add-on

Scaffolding, not product: a way to click something on a screen and say what
is wrong with it, so feedback arrives as "this label on this page" instead of
a sentence typed from memory. The day it stops being useful it should come
out without a trace.

`test/notes/isolation.test.js` checks the list below is still complete.

## Its current state

Off, asked for 2026-11-22, and `NOTES_ENABLED` is deliberately not consulted:
`envOn()` in `index.js` returns false outright. Flipping the default was not
enough on its own, because the variable was still set to `1` on Render from
when this was being built and an explicit variable beats a default, so the
button came back on the next deploy.

Nothing was deleted. The code is all still here and every note ever written
is still in `nte_notes`.

To bring it back: make `envOn()` read the variable again

```js
const envOn = () => envYes(process.env.NOTES_ENABLED);
```

and set `NOTES_ENABLED=1`. The behaviour tests in `test/notes/notes.sh` skip
themselves while it is off and run again as soon as it answers.

The steps below are the other thing — taking it out for good, tables
included. Nobody has asked for that.

## Switching it off without removing it

Leave `NOTES_ENABLED` unset, which is where it is now. `NOTES_ENABLED=0` and
`on: false` in the `notes` settings row do the same. Off means absent: no
routes, no script, no button, nothing in the markup. Notes already written
are kept.

## Its own folders

`src/notes/`, `public/js/notes.js`, `public/css/notes.css`, `test/notes/`,
`migrations/003_notes.sql`, `scripts/notes-drop.sql`.

## What it added outside them

**One mount line in `src/server.js`:**

```js
require('./notes').mount(app).then(...)
```

That is all. No core table changed, no core page edited, no core script
touched — the button mounts itself onto `document.body` and the script tag
arrives through `assets.extra()`, which is generic and was already there.

## The steps

1. `pg_dump "$DATABASE_URL" -t 'nte_*' > notes-backup.sql` if the notes
   still matter.
2. Delete `src/notes/`, `public/js/notes.js`, `public/css/notes.css`,
   `test/notes/`.
3. Delete the mount line in `src/server.js`.
4. Remove the notes lines from `test/run-all.sh`.
5. `psql "$DATABASE_URL" -f scripts/notes-drop.sql`, then delete that file
   and `migrations/003_notes.sql`.
6. Remove `NOTES_ENABLED` from the environment if it is set there.
7. Delete the "Marking up the app" section from `README.md`.
8. `bash test/run-all.sh` — green.

## What stays

`assets.extra()` in `src/assets.js`. Generic, shared with any other optional
module, and does nothing on its own.
