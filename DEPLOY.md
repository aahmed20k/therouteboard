# Deploying Route Board

Nothing is deployed from this repository today. `render.yaml` and `fly.toml`
are starting points, with placeholder service and database names
(`fieldroutes-app`, `fieldroutes-db`). Check them before you use either.

## What it needs

- Node 20 or later
- Postgres 14 or later
- HTTPS in front of it (phones will not share GPS or accept push alerts over
  plain HTTP)

The app is one web process and one database. `npm run migrate` brings the
schema up to date and is safe to run on every deploy; `npm start` serves.

## Environment

Copy `.env.example` and fill in:

| Key | What it is |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `PG_SSL` | Leave blank to decide from the URL; `off` for a private network database, `on` to force TLS |
| `SESSION_SECRET` | 32+ random bytes, hex. `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `APP_URL` | The public address, used in invite links |
| `BUSINESS_TZ` | The time zone your working day runs in, e.g. `America/Chicago` |
| `BOOTSTRAP_EMAIL`, `BOOTSTRAP_PASSWORD` | Creates the first manager account on boot, only while there are no users. Delete the password afterwards. |
| `MAP_TILE_URL`, `MAP_ATTRIBUTION` | Optional. Blank uses OpenStreetMap's free tiles, which is fine for a handful of users. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Optional push alerts. Generate once with `npm run push:keys` and keep them: a new pair silently switches alerts off on every phone. |

## First run

1. Create the database and set `DATABASE_URL`.
2. `npm ci && npm run migrate`
3. Set `BOOTSTRAP_EMAIL` and `BOOTSTRAP_PASSWORD` (10+ characters), start the
   app, and look for `bootstrap: created the first account` in the log.
4. Sign in, delete `BOOTSTRAP_PASSWORD` from the environment.
5. Under Manage, set your home base, product lines and call script.
6. Manage → Data → import your list. Then run **Find street coordinates** so
   arrival detection has real addresses to work with (it uses the free US
   Census geocoder; offices it cannot place are corrected by the first rep
   who taps **I'm here**).
7. Manage → People → invite everyone else.

### Locked out

If the only account has the wrong role or a forgotten password, set
`BOOTSTRAP_EMAIL` to that account, `BOOTSTRAP_ROLE=manager`,
`BOOTSTRAP_FORCE=true` and optionally a new `BOOTSTRAP_PASSWORD`, restart, then
remove `BOOTSTRAP_FORCE`. It only ever touches the one matching account.

## Render

`render.yaml` is a blueprint for a web service and a Postgres in one region,
talking over Render's private network (hence `PG_SSL=off`). Rename the service
and database before using it, and check current plan names and prices.

## Fly.io

`fly.toml` runs migrations as a release command. Create and attach a Postgres
first (the commands are in the comment at the top of the file), and set
`SESSION_SECRET` with `fly secrets set`.

## Alerts on phones

With the VAPID keys set, each person turns alerts on from the dot beside their
name. On an iPhone this only works once the site has been added to the home
screen. Use **Send a test** on each phone the day you set it up.

## Backups

Back up the database and keep the VAPID keys and session secret with it. The
breadcrumb trail is deleted after 30 days by design; visits, calls and leads
are the durable record.
