# Architecture

The target after the switch ([E20](https://github.com/gdgoc-ipb-university/gdgoc-web/issues/846)). Until then production runs on Convex from `gdgoc-web/convex/`, and this repository runs on staging only.

```mermaid
flowchart LR
  browser["Browser<br/>www and league.gdgocipb.com"]
  subgraph mitya["Mitya: gdgoc-web"]
    next["Next.js<br/>pages, /api/auth forward"]
  end
  subgraph aws["aws-dev: gdgoc-api"]
    api["API: Elysia on Bun<br/>api.gdgocipb.com and, from the switch,<br/>convex-site.gdgocipb.com"]
    worker["Worker: same code<br/>pg-boss jobs and crons"]
    pg[("Postgres 17<br/>pgvector")]
  end
  r2[("R2<br/>files, backups")]
  bot["Discord bot"]
  ngonlenin["Ngonlenin"]
  google["Google OAuth"]

  browser -- "pages" --> next
  browser -- "HTTP with the session cookie" --> api
  browser -- "one WebSocket per tab: change notices" --> api
  next -- "/api/auth" --> api
  api -- "OAuth" --> google
  api --> pg
  worker --> pg
  pg -. "NOTIFY, on commit" .-> api
  api -- "presigned PUT and GET" --> r2
  bot -- "/bot/v1, same keys" --> api
  ngonlenin -- "payment.paid webhook" --> api
  worker -- "read pending payments" --> ngonlenin
  pg -. "nightly dump and WAL" .-> r2
```

## Processes

- **API** (`src/app.ts`): every HTTP route and the `/live` WebSocket. Stateless apart from its open sockets, so more than one copy can run behind the tunnel.
- **Worker** (same code, its own entry point): pg-boss jobs and the crons. Crons are scheduled in Postgres, so they run once however many processes are up, and an environment switch pauses them.
- **Postgres**: the only state. Every write goes through `write()`, a `SERIALIZABLE` transaction retried on conflict.

## Contract with the outside

The API keeps the paths production's consumers call today, so the switch moves them all by pointing one hostname at the API:

| Path | Caller |
| --- | --- |
| `/api/auth/*` | the browser, through gdgoc-web's forward; Google and Discord callbacks |
| `/bot/v1/*`, Gogo's sync and memory search | the chapter's Discord bot, with its keys |
| `/league/payments/ngonlenin` | Ngonlenin's `payment.paid` webhook, signed |

`POST /bot/v1/memory/search` takes a JSON query and optional limit, with `Authorization: Bearer <BOT_READ_KEY>`. It shares the read bucket, returns matches without teacher IDs, and reports `meaning: false` for words-only results when Voyage is unavailable.

`GET /bot/v1/gogo/changes?since=0` uses `BOT_SYNC_KEY` with its own rate limit. Pull again from the returned version while `more` is true. Replace local state on `reset` and check the store ID before resuming against a different deployment.

Use `POST /bot/v1/gogo/facts` and `POST /bot/v1/gogo/teachers` to send changes (256 KiB maximum). Use the version from the last pull as the next cursor. A push can return per-change conflicts or refusals.

The same sync key and size limit apply to `POST /bot/v1/gogo/channels` (public channel inventory), `activity` (daily counts) and `import` (one-time snapshot). A repeated import returns 409 with the known live references.

With `BOT_READ_KEY`, the bot can GET `programs`, `events`, `tasks`, `cohorts`, `member-oprec`, `league`, `league/categories/<slug>` and `changes?since=<epoch-ms>` under `/bot/v1/`. List views cache privately for 60 seconds, league guides for five minutes. Changes use the returned `next` cursor.

`GET /bot/v1/discord/<id>/status` and `/member` use the read key with no caching. Only the linked member may receive task progress in a DM. The API omits scores, answers and feedback.

Routes for the frontend are grouped by module under the names of today's Convex functions (`GET /league/mine` for `league.mine`) and called through Eden Treaty with the `App` type.

## Live updates

1. A tab opens one WebSocket to `/live` with its session cookie and subscribes to topics, such as `team:<id>`. The server checks each subscription against the member's access.
2. A write names the topics it changes inside its transaction (`notify(topic, queries)`), which runs `pg_notify`. Postgres delivers it only if the transaction commits.
3. Every API process listens and forwards the notice to its own sockets.
4. A notice says which queries changed, never the data. The page refetches them over HTTP, where the access checks run.

## Shared code

`packages/shared` holds the rules the frontend also runs: league fees and rules, permissions, the Bogor Run engine. Until the switch it is a copy of `gdgoc-web/src/lib` files, listed in `packages/shared/files.txt`; CI fails when a copy differs from gdgoc-web's `main`. After the switch gdgoc-web imports the package instead.

Staff with `gogo.manage` can inspect the sync status and manage facts and rules under `/gogo`. Editing requires the version the form opened with. A stale edit returns `CHANGED`.

The first `/gogo/saveChannel` makes the dashboard settings authoritative. `/gogo/resetChannels` returns control to the bot environment. `/gogo/activity` reports counts for the last 7, 14 or 30 WIB days.

Listing teachers and reading the Gogo audit log require `gogo.manage`. Only `gogo.teachers.manage` grants candidate search, approval and removal.
