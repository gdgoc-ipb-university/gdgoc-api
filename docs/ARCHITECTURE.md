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
    monitor["Client IP monitor<br/>systemd timer"]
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
  monitor -- "read-only auth counters" --> pg
  monitor -- "five-minute query" --> analytics["Cloudflare Analytics"]
  monitor -- "private push" --> kuma["Uptime Kuma"]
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
- **[Client IP monitor](../deploy/README.md#client-ip-monitor)**: an optional, separately installed one-minute process. It reads the dump role's auth counters and Cloudflare aggregates, not the API or worker. There is no request-path instrumentation.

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

`POST /bot/v1/gogo/dms` (gdgoc-web#929) takes the DMs people have with Gogo, as new messages, edits and deletes, and what became of the staff replies the bot sent. It answers with the replies still waiting and the conversations staff hold. The bot also calls it with both lists empty, about every 10 seconds, to pick up replies. A message is stored once per Discord id. One that is a Discord reply may carry `replyTo`, the id of the message it answers (gdgoc-web#939): `/gogo/openDm` and `/gogo/dmThread` return who wrote that one and its first 200 characters, looked up only in the same conversation, or say it was deleted or isn't here. A change to a message also gives its version to the replies to it, so a poll brings them with a fresh quote. A reply is handed out until its outcome arrives, so sending it once is the bot's job; after 12 hours it fails instead. The daily `gogo.purge` deletes messages 30 days after they were sent, and deleting an account deletes its conversation. No text goes to the logs.

A `reaction` event (gdgoc-web#945) adds or removes the person's or Gogo's emoji on a message, or clears one emoji or all. Reactions are kept on the message's row, so they go with it. `at`, when the bot saw the event, keeps one that comes again, or late, from undoing a newer one. An event on a message that isn't here waits in `gogo_dm_early_reactions`: it is applied when the message comes or a staff reply gets its Discord id, and the daily purge drops it after a day. A reaction changes the versions, so polls bring it, but not the conversation's place, unread mark or takeover.

The person has to be told that moderators read the chat before staff's first message. A bot that sends the notice first says `startsDms: true` in its push (gdgoc-web#947). While the last call came without it, nobody can start a chat, and messages of a chat staff started (`needs_notice`) aren't handed out until one of them went out or the bot reports a message there.

With `BOT_READ_KEY`, the bot can GET `programs`, `events`, `tasks`, `cohorts`, `member-oprec`, `league`, `league/categories/<slug>` and `changes?since=<epoch-ms>` under `/bot/v1/`. List views cache privately for 60 seconds, league guides for five minutes. Changes use the returned `next` cursor.

`GET /bot/v1/discord/<id>/status` and `/member` use the read key with no caching. Only the linked member may receive task progress in a DM. The API omits scores, answers and feedback.

Routes for the frontend are grouped by module under the names of today's Convex functions (`POST /league/mine` for `league.mine`) and called through Eden Treaty with the `App` type.

Members submit and read their own requests at `/techSupport/submit` and `/techSupport/mine`.
Only holders of `techSupport.handle` can read `/techSupport/queue` or update a request at `/techSupport/handle`.
Submissions and status changes publish `staff:support` on the Postgres channel `live` for #4.

Verified accounts manage their own drafts under `/appreciations`. Each write checks the revision. Only
`appreciations.review` holders see submitted records in the queue, search and history or add a review.

Under `/gatherings`, staff with `gatherings.manage` manage the schedule and door helper grants.
Helpers see only the gatherings they help with. Status counts and audience sizes follow the visible list.

At an open door, staff and assigned helpers can scan a current member card or check someone in by
hand. Only staff can export the attendance list or undo check-ins. Members see their own history.

`/cohorts` shows staff the program list with enrolment counts. Staff with `programs.manage` edit
the roster definitions. A verified account can check its invitation and claim enrolments before
onboarding. The internal `seedCatalyst` mutation creates the first Catalyst cohort once.

Roster reads require `programs.view`, changes and import planning require `programs.manage`, and
the Bevy export of active participants requires `members.export`. Import preserves withdrawals.

Cohort managers assign one team per active participant. The participant's `myTeams` view shares
only teammate names and role labels and leaves withdrawn participants out.

Only cohort managers grant mentoring per role. A mentor sees the names of active participants
in those roles. Active participants cannot also become mentors of their own cohort.

The Challenge worker rebuilds `/flags/board` and per-task counts in one transaction. A burst
of solves requests one refresh after ten seconds. `/flags/solves` is for assignment reviewers.

`/assignments/submitFlag` checks the audience and deadline, then counts attempts and awards
locked points in the same serializable write. Staff with the answer cannot compete. A committed
attempt invalidates `challenge:<assignmentId>`; the worker publishes `board:challenge` after rebuilding.

A flag task may have a tutorial (gdgoc-web#970), kept in `assignment_tutorials` and never on the assignment.
`/assignments/get` gives its text to task managers and to members who opened it; everyone else in the audience
learns only that it exists and its cost. `/assignments/openTutorial` records one open per member and task in
`flag_tutorial_opens` and returns the text. Opening before the solve marks the solve `with_tutorial`, which costs 20%
of the maximum points and skips first blood. The open and the solve each read what the other writes in serializable
transactions, so a race between them never gives both the text and full points. Opening after solving is free.

Assignment editors need `assignments.manage`. The editor retains prior slugs, validates cohort roles
and rich instructions, and protects tasks with submissions or solves from deletion or a return to draft.

Members read their own assignment status under `/assignments`. Detail opens by current slug,
previous slug or ID. Only editors get a flag's answer. Download URLs for the caller's own files
expire after 15 minutes and use `ASSIGNMENT_SUBMISSIONS_BUCKET`.

`/assignments/generateUploadUrl` takes `assignmentId`, `size` and `contentType` and returns
`{ url, storageId }`. PUT the file within five minutes using the declared type, exact size and
`If-None-Match: *`. Then call `attachFile` with that key, task and name. The API reads R2 metadata
outside the write transaction. Pending files expire after 24 hours. The worker purges rejected,
superseded and abandoned uploads. Production needs PUT, HEAD, GET and DELETE access to
`ASSIGNMENT_SUBMISSIONS_BUCKET`; the browser's PUT must be allowed by bucket CORS.

Staff with either assignment management or global review access can list all tasks. Only
managers grant reviewers. The personal review queue includes cohort mentors and individual
reviewers and leaves out automatically scored tasks.

A global assignment reviewer, an assigned reviewer or a mentor of the target role can grade a
submission. The latest review and history are written together. Requests for revision reopen a
closed task for the named submitter only. Submission rows expose email to global reviewers,
and CSV pages require the separate `members.export` key to include addresses.

Missing work is counted from active community members or the target cohort roster, including
unclaimed places. Only global reviewers see email addresses. The participant overview includes
teammates by name and the caller’s submitted work or locked Challenge points.

The `/league` routes use a participant profile for the current season, independent of chapter membership.
Team changes enqueue Discord sync in the write transaction and publish a `team:<id>` invalidation on Postgres
channel `live` for #4. The judging code stays on the staff side.

Staff use `/leagueStaff` for the team list, totals and export. Only `league.manage` can import registrations
through `/league/importRegistrations`, which looks up the current captains again.

Ngonlenin can take time to find a new payment. The minute poll and the check before issuing a new code
ignore a 404 until ten minutes after expiry. From that instant a 404 expires the pending attempt and
records the reason once. Other read failures remain retryable. A later confirmed payment still counts.

For submitted works, the captain gets a signed PUT from `/leagueUploads/request` and calls
`/leagueUploads/confirm` after the upload. The API protects a private snapshot and queues its
verification in pg-boss. `checking: true` identifies a received file, not a verified download.
Repeating confirmation returns the current verdict. The worker records the hash or rejection. The work
remains unsubmitted until the captain saves it. The existing audited download serves the team and staff. The captain submits the whole form to `/leagueSubmissions/save`
with the version that was open. Identical retries return the same receipt.
Each request, confirmation and save has its own server timestamp at the HTTP handler, after the
complete body arrives but before session lookup. The submission window uses that timestamp through
storage work and transaction retries. A save received at the last millisecond counts and its receipt
shows that time. An upload started on time does not extend the deadline for confirmation or saving.
The file's upload time records confirmation arrival, not the end of verification. Concurrent confirms
from the same captain share the in-flight operation. Pass one optional `requestId` per file selection
to renew an expired PUT or recover a lost response without claiming another upload. Only the same
captain, team and file metadata may reuse it, and never after verification starts or near cleanup.

A complete, accepted save can name checking files, never an unconfirmed grant. In that case
`pending: true` acknowledges arrival without a receipt. The team sees `verification.submittedAt`
and any `verification.error` on `current`. The latest on-time form **that passes** wins.
The team keeps earlier pending forms in descending HTTP arrival order until a newer form passes.
An unresolved newer form blocks older receipts. If C fails, check B, then A. The first passing
form earns one receipt at its own arrival time, never the replacement's or the worker's time.
If none pass, the existing receipt (if any) stands. No edit after close can enter the chain.

The newest refusal remains visible while an earlier attempt is checked (`verification.refused`)
and after it settles (`verification.error`). The captain can resume from `verification.form`:
the latest attempted links and same-team files, excluding refused files. Unfinished checks are
explicitly marked. Older attempts and private storage keys are never returned.

Only a content verdict can reject a file. A worker crash, timeout, missing storage configuration
or failed read leaves the snapshot private and checking. Each job has a two-minute lease.
Every minute `leagueUploads.reconcile` requeues up to 500 checks without a created, active or
retrying job. It also queues `leagueSubmissions.finish` for up to 500 teams with a pending
hand-in whose files are settled but the receipt decision is missing. That job always rereads the
current chain. The incident channel reports both overdue files and overdue settled hand-ins,
even with a live job, after `LEAGUE_VERIFICATION_ALERT_MINUTES` (default 5). Pausing crons pauses recovery.

Registration documents use `/leagueDocuments`. Reviewers accept them or ask for a replacement with a reason.
Statements for withdrawals and removals use `/leagueWithdrawals`. Each staff queue has its own review
permission. The API publishes query names to `staff:documents`, `staff:withdrawals` and the team's topic
inside the transaction. Browser PUTs write only to temporary objects. The API saves the verified bytes
under a new private key; reusing a PUT cannot change accepted files. The worker deletes superseded files,
temporary objects and abandoned verification copies through `leagueDocuments.purge`.

The API checks the declared length with HEAD and conditionally copies the incoming ETag to a new
private key using R2 CopyObject. It verifies that snapshot, not the replayable PUT target. The
[R2 checksum table](https://developers.cloudflare.com/r2/api/s3/api/#checksum-types) lists SHA-256
as composite only, not a full-object digest for HEAD. The API therefore hashes the snapshot once
in sequential GET ranges of at most 1 MiB. For poster dimensions it reads the PNG header (24 bytes)
or JPEG markers (64 KiB ranges until the frame), reusing those bytes for the hash. Per verification:
one range in flight, 24 header bytes, up to 10 JPEG marker bytes and constant hash state, excluding
transport overhead. Copy responses are checked separately; a 200 with an embedded error is not success.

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

Solving the flag task `join-our-discord-server` gives the Flag Hunter role, key `flag-hunter`. The task is found
through `assignment_slugs`, which keeps old slugs, so renaming it is safe. A correct flag queues
`discordRoles.syncOwner` in the same transaction; other flag tasks queue nothing.
**Release a new role key to both the API and the worker before adding it to `DISCORD_ROLE_IDS`:** a key the
running code doesn't know turns the whole map off. Before rolling back to code without the key, take it out.

Bogor Run issues a signed seed at `POST /bogorRun/issueRun`. `POST /bogorRun/submitRun` replays the inputs with
the shared engine and saves a verified score once. The worker prunes run records after 30 days, keeping bests and
counts. The public `/bogorRun/leaderboard` shows ten scores. Members see a hundred on `/bogorRun/board`, with
a separate hidden list for holders of `games.moderate`. They hide and restore players through `/bogorRun/setHidden`.
Changes publish `board:run` on Postgres channel `live` for the bridge in #4.

## Live updates

The API process listens on PostgreSQL channel `live` before accepting requests. Use
`await notify(ctx.db, topic, ["module.query"])` from `src/live/notices.ts` inside a mutation.
The browser sends `{"type":"subscribe","topic":"team:42"}` or the corresponding `unsubscribe`.
The server replies with `subscribed` or `refused` for each subscribe. Changes carry only
`{"topic":"team:42","queries":["league.mine"]}`. Reconnect and resubscribe when the socket closes,
including session renewal every five minutes. A `{"type":"refresh"}` message after the database
listener reconnects means refetch every active live query, as a socket reconnect does.


1. A tab opens one WebSocket to `/live` with its session cookie and subscribes to topics, such as `team:<id>`. The server checks each subscription against the member's access.
2. A write names the topics it changes inside its transaction (`notify(topic, queries)`), which runs `pg_notify`. Postgres delivers it only if the transaction commits.
3. Every API process listens and forwards the notice to its own sockets.
4. A notice says which queries changed, never the data. The page refetches them over HTTP, where the access checks run.

## Shared code

`packages/shared` holds the rules the frontend also runs: league fees and rules, permissions, the Bogor Run engine. Until the switch it is a copy of `gdgoc-web/src/lib` files, listed in `packages/shared/files.txt`; CI fails when a copy differs from gdgoc-web's `main`. After the switch gdgoc-web imports the package instead.

## Browser hook for live queries

In gdgoc-web's client adapter, create the hook once at module scope. Pass React's own hooks so the
browser uses the same React instance as the app. No connection opens during server rendering.

```ts
import { useEffect, useRef } from "react";
import { createUseLive } from "gdgoc-api/packages/shared/live";

export const useLive = createUseLive(apiUrl, { useEffect, useRef });
```

In a component with the corresponding TanStack Query results, pass their refetch functions.
Use a null topic when the screen has no team. Set the last argument only while a payment code is live.

```ts
const topic = teamId ? `team:${teamId}` : null;
useLive(topic, "league.mine", home.refetch);
useLive(topic, "leaguePayments.current", payment.refetch, codeIsLive);
```

A subscription acknowledgement refetches the topic on initial connect and reconnect. A notice
refetches the named queries only. Pending payments poll every five seconds while disconnected.
The last unmount cancels polling and reconnect timers and closes the tab's socket.

Staff with `gogo.manage` can inspect the sync status and manage facts and rules under `/gogo`. Editing requires the version the form opened with. A stale edit returns `CHANGED`.

The first `/gogo/saveChannel` makes the dashboard settings authoritative. `/gogo/resetChannels` returns control to the bot environment. `/gogo/activity` reports counts for the last 7, 14 or 30 WIB days.

Listing teachers and reading the Gogo audit log require `gogo.manage`. Only `gogo.teachers.manage` grants candidate search, approval and removal.

Reading and answering Gogo's DMs needs `gogo.dms` (gdgoc-web#929), which Admin doesn't have. `/gogo/openDm` records who opened a conversation, once per WIB day, and returns its latest messages. `/gogo/dmThread` refuses anyone without that day's record. `/gogo/dms` and `/gogo/dmThread` take the version the page last had and leave out what didn't change. `/gogo/dms` also says when Gogo last called and which conversations hold something the viewer hasn't read; `/gogo/readDm` moves that mark. `/gogo/dmAttachments` asks Discord for one message's files and stickers (gdgoc-web#944) with Gogo's token, after the same checks as `/gogo/dmThread` (gdgoc-web#938): it answers with their names, types, sizes and Discord's own short-lived addresses, on Discord's hosts only, and nothing of it is stored or logged. `/gogo/replyDm` queues a reply once per client id and stops Gogo's own answers there for 12 hours; `/gogo/handBackDm` ends that early. Staff start a chat with `/gogo/startDm` (gdgoc-web#947): `/gogo/dmRecipients` finds at most five members who linked Discord for three or more typed characters, and `/gogo/dmRecipient` says who a Discord ID or an exact username is, from Discord's own answer about our server, without the privileged Server Members intent. A second start with the same person returns the conversation that is there. Limits: five new chats a WIB day per staff member, twenty in total, counted from the audit log. `/gogo/removeDm` also needs `members.delete`. `/gogo/dmAudit` lists who did what, without text. None of them answers while viewing the site as another account.
