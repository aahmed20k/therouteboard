# Generalisation notes

Working log for turning the single-business copy into a generic product.
Stage 1 = remove the original business. Stage 2 = business-specific parts
become per-account settings. Multi-company, sign-up and billing are out of
scope.

## Local setup used

- Postgres 16, local only, port 5433 (the test suites hardcode 127.0.0.1:5433).
- `.env` (gitignored) points at `postgres://postgres@localhost:5433/routeboard`.
- Playwright installed with `--no-save` at 1.63.0, the version that matches the
  browser build already on this machine. Not added to package.json (the repo
  keeps it out on purpose).
- No hosted database, no deployed service, nothing deployed.

## Baseline before any change (clean reset, full `npm test`)

5554 passed, 30 failed, 1 suite did not report. ~30 minutes.

- 29 failures + the non-reporting suite are push notifications: no VAPID keys
  in the local `.env`. Environment, not code. Fix: generate local keys.
- 1 failure in "people come and go" (`test/people-change.sh`, "and says who it
  belonged to"). Not yet investigated.
- Geocoding fails offline (no outbound network); the app falls back to ZIP
  centroids and the suites still pass.

## Open questions (sent to owner, waiting)

See the plan message. Answers go here once given.

## Decisions

(none yet)

## Skipped

(none yet)
