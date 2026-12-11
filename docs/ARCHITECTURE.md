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

Routes for the frontend are grouped by module under the names of today's Convex functions (`GET /league/mine` for `league.mine`) and called through Eden Treaty with the `App` type.

The browser links Discord through Better Auth. A per-account bucket guards `/api/auth/link-social`, and the
Discord callback queues `discord.join` after the provider account commits. The worker reads a fresh token through
Better Auth, verifies the Discord ID and joins the server. `POST /discord/mine` reads that status,
`/discord/retryJoin` retries a failed join and `/discord/unlink` removes the association without leaving the server.

Staff with `members.view` can check role failures at `POST /discordRoles/health`. A holder of
`discord.resync` can request a run for one member at `POST /discordRoles/resync`. The nightly
`discordRoles.reconcile` job repairs missed link callbacks and schedules role checks in pages of 20.
Keep `DISCORD_ROLE_IDS` unset on staging. Before adding a managed role in production, an operator can
run `bun tools/discord-preview.ts <key> <roleId>` with the deployment settings. It only reads Discord
and reports affected accounts by ID and username, so keep the output private.

## Live updates

1. A tab opens one WebSocket to `/live` with its session cookie and subscribes to topics, such as `team:<id>`. The server checks each subscription against the member's access.
2. A write names the topics it changes inside its transaction (`notify(topic, queries)`), which runs `pg_notify`. Postgres delivers it only if the transaction commits.
3. Every API process listens and forwards the notice to its own sockets.
4. A notice says which queries changed, never the data. The page refetches them over HTTP, where the access checks run.

## Shared code

`packages/shared` holds the rules the frontend also runs: league fees and rules, permissions, the Bogor Run engine. Until the switch it is a copy of `gdgoc-web/src/lib` files, listed in `packages/shared/files.txt`; CI fails when a copy differs from gdgoc-web's `main`. After the switch gdgoc-web imports the package instead.
