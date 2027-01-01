# gdgoc-api

The backend of [gdgocipb.com](https://www.gdgocipb.com) and [league.gdgocipb.com](https://league.gdgocipb.com): sign-in, members, programs, Challenge, Tech League registration and payments, Discord linking, and the API the chapter's Discord bot reads. The frontend lives in [gdgoc-web](https://github.com/gdgoc-ipb-university/gdgoc-web).

**Status: being built.** Production still runs on Convex from `gdgoc-web/convex/`. This repository replaces it under epic [E20](https://github.com/gdgoc-ipb-university/gdgoc-web/issues/846), decided in [gdgoc-web ADR 0025](https://github.com/gdgoc-ipb-university/gdgoc-web/blob/main/docs/decisions/0025-backend-on-elysia-bun-postgres.md). Production switches over in one scripted night once every check in the epic's gate holds.

## Tech stack

| Part | Choice |
| --- | --- |
| Runtime | [Bun](https://bun.sh) |
| HTTP and WebSockets | [Elysia](https://elysiajs.com) |
| Database | PostgreSQL 17 with `pgvector` and `pg_trgm` |
| Schema and migrations | [Drizzle](https://orm.drizzle.team) |
| Jobs and crons | [pg-boss](https://github.com/timgit/pg-boss), in a separate worker process |
| Sign-in | [Better Auth](https://www.better-auth.com) with cookie sessions, shared with `www` and `league` |
| Files | Cloudflare R2, presigned uploads and downloads |
| Frontend types | [Eden Treaty](https://elysiajs.com/eden/treaty/overview), from the `App` type in `packages/shared` |

## Layout

```text
src/               the Elysia app: app.ts, modules/<name>/, auth/, live/, jobs/
packages/shared/   rules shared with gdgoc-web, and the API's type for Eden Treaty
drizzle/           schema and migrations
tools/             convert (Convex export to Postgres), compare, delta, cutover.sh
deploy/            systemd units and the deploy script
test/              helpers for bun test against Postgres
docs/              architecture, decisions
```

The layout fills in as the sub-issues of E20 land; [#2](https://github.com/gdgoc-ipb-university/gdgoc-api/issues/2) lays the foundation.

## Setup and run

You need Bun 1.4 or newer and Docker (for a local Postgres).

```bash
bun install
bun run check   # ESLint, then TypeScript
bun run drift   # packages/shared still matches gdgoc-web
bun test        # needs DATABASE_URL pointing at a Postgres 17 database
```

A local database:

```bash
docker run -d --name gdgoc-api-pg -p 55432:5432 \
  -e POSTGRES_USER=gdgoc -e POSTGRES_PASSWORD=gdgoc -e POSTGRES_DB=gdgoc \
  pgvector/pgvector:pg17
export DATABASE_URL=postgres://gdgoc:gdgoc@127.0.0.1:55432/gdgoc
```

After changing a table in `src/db/schema/`, generate its migration and commit it with the change:

```bash
bun run db:generate   # writes drizzle/NNNN_*.sql; the tests apply every migration to a fresh database per test file
```

Run the API:

```bash
bun run dev     # restarts on change; http://127.0.0.1:3340/health, the API spec at /openapi
```

Run the worker, which runs the crons in `src/jobs/schedule.ts` (pg-boss, in the `pgboss` schema it creates):

```bash
bun run worker
bun tools/crons.ts status             # paused or not, and which crons have a handler yet
bun tools/crons.ts pause "the move"   # scheduled runs do nothing from their next run; no restart needed
bun tools/crons.ts resume
bun tools/crons.ts run viewAs.expireDue   # one cron's handler now, paused or not
```

A cron is scheduled once its handler is registered in `src/jobs/handlers.ts`; until then the worker logs it as left
out, and `bun tools/crons.ts check` (the "Cron handlers" CI job) fails naming the issue that ports it. The last
failed try of a run posts to the incident channel, at most once per cron every ten minutes. View-as access ends at its
deadline whether or not the worker runs; `viewAs.expireDue` only deletes due rows and logs their end, and catches up
after downtime.

## Environment variables

Every pull request that adds a variable adds its row here, and says in its "Deployment prerequisites" where it must be set. Never commit a value: `.env` files are ignored, and production secrets live on the hosts only.

| Variable | Used by | Purpose |
| --- | --- | --- |
| `BOT_SYNC_KEY` | API | Secret. Gogo sync requires its own key of at least 32 characters. Unset, short or equal to BOT_READ_KEY returns 503 |
| `BOT_READ_KEY` | API | Secret. Bearer key for bot reads including memory search. Unset returns 503 |
| `VOYAGE_API_KEY` | API, worker | Secret. Enables Voyage embeddings for Gogo memory. Unset skips embedding and leaves word search available |
| `DATABASE_URL` | API, worker, tests | Postgres connection string. Required |
| `CONVEX_TABLE_NUMBERS` | API, worker, migration | Target-specific ID map from the [T0 export](tools/migration/CUTOVER.md). Required before starting any writer for cutover |
| `MIGRATION_DATABASE_URL` | Cutover operator only | Separate login for the [Postgres fence](tools/migration/CUTOVER.md), never the runtime login |
| `SITE_URL` | API | Where sign-in starts and Google returns: the site, which forwards `/api/auth` here (`https://www.gdgocipb.com`). Required |
| `LEAGUE_URL` | API | Tech League's host, trusted as a sign-in origin (`https://league.gdgocipb.com`) |
| `AUTH_COOKIE_DOMAIN` | API | Parent domain for the auth cookies, so one login covers both hosts (`gdgocipb.com`) |
| `BETTER_AUTH_SECRET` | API | Signs cookies, encrypts OAuth tokens; production's value, or every member is signed out. A secret, required |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | API | Google sign-in, set together. The secret is a secret |
| `AUTH_FORWARD_KEY` | API | Shared with gdgoc-web's `/api/auth` forward so the member's IP it sends is believed. A secret |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID` | API, worker | Discord linking and the server join; all four or Discord stays off. The secret and token are secrets |
| `DISCORD_ROLE_IDS` | API, worker | The Discord roles the site manages, as `key=ID` pairs; the keys are in `packages/shared/src/lib/discord-roles.ts`. An unknown key turns every role off, so release its code first. The member page says whether the role sync is on |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `LEAGUE_SUBMISSIONS_BUCKET` | API, worker | Private league files. Use a dedicated bucket per deployment. The API needs read/write access and browser PUT CORS for `Content-Type`; the worker needs read and delete access. Missing configuration disables uploads and downloads and fails verification and purge jobs. |
| `ASSIGNMENT_SUBMISSIONS_BUCKET` | API, worker | Private bucket for assignment files, using the shared R2 credentials. A missing bucket disables assignment uploads and downloads. |
| `MEMBER_PHOTOS_BUCKET` | API, worker | Members' profile photos, with the same R2 credentials: presigned uploads, one-hour photo URLs, deletes by the worker. Without it, photo uploads are off and the Google photo shows |
| `R2_ENDPOINT` | API | Optional S3-compatible endpoint in place of the R2 account endpoint |
| `APPRECIATION_ADMIN_EMAILS` | API | Owners' emails, comma-separated; a verified one holds every permission |
| `LEAGUE_MAINTENANCE`, `LEAGUE_MAINTENANCE_FROM`, `LEAGUE_MAINTENANCE_UNTIL`, `LEAGUE_MAINTENANCE_KIND` | API | Pause `registration`, `payment` or `all`. Optional ISO times with offset and wording `jeda` or `pemeliharaan` |
| `NGONLENIN_API_KEY` | API, worker | Secret used for creating and reading payment attempts |
| `NGONLENIN_API_URL`, `NGONLENIN_MERCHANT_ID` | API, worker | The default URL uses v1. For the merchant API set its base URL and the merchant UUID on both processes |
| `NGONLENIN_WEBHOOK_SECRET` | API | Verifies the body of `POST /league/payments/ngonlenin`. Without it the endpoint returns 503 |
| `LEAGUE_VERIFICATION_CONCURRENCY` | Worker | Simultaneous Tech League work checks per worker process. Optional integer 1–64, default 8. Use one worker process for that total cap. |
| `LEAGUE_VERIFICATION_ALERT_MINUTES` | Worker | Alert through `INCIDENT_WEBHOOK_URL` for file checks or unsettled receipts older than this many minutes. Positive integer, default 5. Keep crons enabled for recovery. |
| `LEAGUE_PAYMENT_TEST`, `LEAGUE_SUBMISSIONS_OPEN` | API | Staging only. Set to `true` to show test payment or early submissions |
| `LEAGUE_DOCUMENTS_CLOSES_AT`, `LEAGUE_SUBMISSIONS_CLOSES_AT` | API | Staging only. Override document or work deadlines with ISO times including the offset |
| `LEAGUE_TEAMS_OPEN` | API | `true` opens Tech League's team registration and the member oprec's league path early. Staging only; production never sets it |
| `API_URL` | API | Its public origin, as incident alerts name it (`https://api.gdgocipb.com`) |
| `INCIDENT_WEBHOOK_URL` | API, worker, deployment | Discord webhook of the incident channel; unset turns alerts off. A secret |
| `GDGOC_BACKUP_REMOTE`, `RCLONE_CONFIG` | Backups, PostgreSQL archive | Scoped R2 remote and absolute private config path in archive.env |
| `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, `PGPASSFILE` | Backups, [client IP monitor](deploy/README.md#client-ip-monitor) | Local PostgreSQL connection and absolute password file path. The monitor uses the read-only dump role, never the base backup or application role. Port defaults to 5432. |
| `KUMA_PUSH_URL` | Backups, client IP monitor | Secret HTTPS push URL. Use separate monitors for nightly dumps, weekly base backups and client IPs. |
| `CF_ZONE_ID`, `CLOUDFLARE_ANALYTICS_TOKEN` | Client IP monitor only | Production zone and its read-only Analytics token |
| `IP_REQUEST_THRESHOLD`, `AUTH_LIMIT`, `EDGE_EVENT_THRESHOLD` | Client IP monitor only | Optional alert thresholds: over 500 requests per IP/host, at least 60 per auth key, over 300 combined 429 and security events |
| `PORT` | API, deployment | Port on 127.0.0.1, default 3340 |
| `DEPLOY_TARGET` | Deployment, API and worker units | Required host choice in target.env, either `staging` or `production` |
| `NOTIFY_SOCKET` | Worker | Supplied by systemd for the worker's readiness notification |

## Migration checks

Run [the read comparator](tools/migration/README.md) against two isolated rehearsal copies with matching data.

## Deployment

The [deployment guide](deploy/README.md) covers private systemd user units, the branch timer and
loopback PostgreSQL 17. The deployer builds and migrates before switching `current`. It checks API
`/health` and worker readiness, restores the previous build on failed activation and holds the bad SHA.
Isolated local rehearsals of both branch paths do not establish host, tunnel or cutover readiness.

- **Staging:** Evergarden OCI tracks `main`. Confirm `api.gdgocipb.space` and the tunnel before connecting the Tsukuru frontend. Start with scheduled work paused.
- **Production:** aws-dev tracks `release` only. Wait for a maintainer-approved release containing the API. `api.gdgocipb.com` is the planned API origin; `convex-site.gdgocipb.com` stays on Convex until the [separately approved switch](tools/migration/CUTOVER.md).

[PostgreSQL backup and restore templates](deploy/BACKUPS.md) cover local PostgreSQL 17, nightly
dumps, physical base backups, WAL archiving to R2 and Kuma heartbeats. The R2 restore rehearsal
remains a cutover prerequisite.

Releasing is a `main` → `release` pull request merged with a merge commit, only when the maintainer asks.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before your first pull request: issue and approach comment first, `feature/`, `fix/` or `chore/` branches, small Conventional Commits, pull requests under about 500 lines. Architecture is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), decisions in [docs/decisions/](docs/decisions/README.md), and how to port a Convex module in [docs/PORTING.md](docs/PORTING.md).
