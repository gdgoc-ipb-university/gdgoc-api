# API and worker release units

These are operator templates for #17. Installing them and verifying each host are separate steps.
The production cutover still depends on E20. The timer must remain off until the host is ready for that branch.

| Host | `DEPLOY_TARGET` | Branch | Frontend |
| --- | --- | --- | --- |
| Evergarden OCI | `staging` | `main` | Tsukuru, `www.gdgocipb.space` |
| aws-dev | `production` | `release` | `www.gdgocipb.com` and `league.gdgocipb.com` |

## Host prerequisites

Ask the host administrator for a dedicated unprivileged account with a private home (0700), its own UID,
a persistent systemd user manager (linger) and no sudo, Docker group or access to other deployments.
Use a real login session for that account: changing `HOME` does not change systemd's `%h` or user bus.
On Evergarden, reserve separate disk and memory budgets for builds, PostgreSQL and WAL before installation.
Do not reuse the operator or CI account. Give staging its own database, buckets and credentials.

Install the Bun version pinned in package.json at `~/.bun/bin/bun`, plus Node on the unit PATH for
TypeScript, Git, SSH, tar, flock and systemd-notify. Keep an initialized PostgreSQL 17 service on loopback
on the same host. Precreate `vector` and `pg_trgm` as the database administrator. The runtime role needs
rights to apply Drizzle migrations and manage the pg-boss schema, not SUPERUSER or CREATEROLE.
Reserve a different administrative login for [cutover and fencing](../tools/migration/CUTOVER.md).
Keep backup settings in the backup files only: Bun SQL can prefer `PGDATABASE` over `DATABASE_URL`.

- Create `~/gdgoc-api/repo.git` as a bare clone with read-only origin access to this repository. Configure its
  deploy key under `~/credentials/gdgoc-api/`. Verify GitHub's host key independently. The script fetches only
  the selected branch, never pushes and never merges.
- Create `~/.config/gdgoc-api/target.env` with exactly one assignment, such as `DEPLOY_TARGET=staging`.
  Create `~/credentials/gdgoc-api/runtime.env` with the [runtime variables](../README.md#environment-variables)
  for the API and worker in systemd EnvironmentFile syntax. Keep the credentials directory mode 0700 and
  files 0600, owned by the running account. For cutover, the URLs and `CONVEX_TABLE_NUMBERS` must be literal,
  unquoted one-line assignments. Set `INCIDENT_WEBHOOK_URL` for incident notifications after isolation
  tests. Keep `DISCORD_ROLE_IDS` unset on staging.
- Both processes need the same `MEMBER_PHOTOS_BUCKET`, `LEAGUE_SUBMISSIONS_BUCKET`,
  `ASSIGNMENT_SUBMISSIONS_BUCKET` and R2 credentials. Scope the application token to these private buckets
  for reads, uploads and cleanup. Permit browser PUT with Content-Type from the corresponding frontend
  origins. Keep backup credentials separate.

## First deployment

1. From a reviewed checkout, install the controller **outside** `current`. Bun reads the script; only
   the Bun binary must be executable. Install the units under the same account and refresh them together.

   ```bash
   umask 077
   install -Dm600 deploy/deploy.ts ~/.local/bin/gdgoc-api-deploy.ts
   install -Dm644 -t ~/.config/systemd/user deploy/gdgoc-api{,-worker,-deploy}.service deploy/gdgoc-api-deploy.timer
   systemctl --user daemon-reload
   ```
2. Verify the selected branch contains the API, worker, `deploy/target.ts` and `deploy/migrate.ts`.
   Never substitute `main` for an unprepared `release`. Keep timers off. For an isolated check leave
   external integrations unset, use generated local credentials and an empty private database.
3. **Pause before starting either unit.** A fresh database defaults to running schedules. From the
   reviewed revision with frozen dependencies and the runtime environment supplied privately, run
   `bun deploy/migrate.ts staging` (use `production` for release), `bun tools/crons.ts pause preparation`
   and `bun tools/crons.ts status`. Verify the pause. Do not source an EnvironmentFile as shell code.
   One-off jobs still run. For a cutover candidate, install the target's T0 ID map before any writes.
4. Run `systemctl --user start gdgoc-api-deploy.service` once. Check `~/gdgoc-api/current/.deploy-ok` against
   the approved SHA, `http://127.0.0.1:PORT/health` for `{"ok":true}`, and both units individually with
   `systemctl --user is-active`. Worker activation waits for pg-boss and handler registration. Confirm
   the pause again. Enable both app units at boot only after success.
5. Rehearse a failed health check on isolated builds. Enable the timer only after approval for routine
   deploys; leave it disabled throughout the [switch and rollback window](../tools/migration/CUTOVER.md).
   The switch requires port 3340, the confirmed staging alias `api.gdgocipb.space` or production
   `api.gdgocipb.com`, verified frontend cookies, trusted origins and WebSocket upgrades. Provisioning
   those routes is separate from switching the production Convex HTTP rule.

An isolated systemd rehearsal with local `main` and `release` refs, PG17/pgvector and paused schedules
verified HTTP 200, a candidate-only HTTP 503, rollback to the prior API and worker, and a retry with no
rebuild or restart. This did not install either host, exercise a public tunnel or promote a release.

## Failure handling

Each run fetches the branch into a bare repository, unpacks a fresh directory in `~/gdgoc-api/builds/`,
installs with a frozen lockfile and typechecks before migrating. Only the migration command receives the
application environment. After an atomic switch of `current`, both units restart. The worker signals readiness
after registering its jobs. The API must return `{"ok":true}`, and both units must be active.

On failure the release script restores the previous link and restarts both units. A first failure without a
known-good release stops both units. A `switching` marker makes an interrupted activation recover before another
deployment. While this marker exists, both units require the deploy service's runtime directory to start;
after a reboot, run the deploy service to recover before starting either unit directly.
Systemd's post-stop hook also reports timeouts and forced termination when the script cannot send its own alert.
If the rollback itself fails, inspect both journals and restore the last healthy services before
resuming the timer. A `failed` marker holds that commit until the branch advances or an operator resolves the
cause and removes the marker. Preserve the active build and recent healthy builds when pruning older directories.

Rollback switches code only. Keep schema changes compatible with the prior version. Rehearse restoration
from a separate backup before any destructive migration. See [backup templates](BACKUPS.md). Host validation, backup rehearsal and the public
traffic switch remain operator work.

## Tech League deadline burst (staging only, operator scheduled)

Use a reviewed staging checkout on Evergarden, **not** the running service directory or its env.
Reserve the host, network and R2 budget first. The runner starts its own loopback API (port 63340)
and one-off job worker without crons. It measures origin and R2, not Cloudflare or browser rendering.

1. Choose a fresh 16-character lowercase hex run ID. Provision a dedicated, empty, private
   `gdgoc-staging-load-<id>` bucket with an expiry rule as a safety net. Issue a staging key restricted
   to that bucket (list, read, write, copy, delete). Budget up to 40 GiB of uploads, plus reads and
   temporary server-side copies. Never share the bucket or reuse the ID.
2. Use a disposable local PostgreSQL 17 cluster on `127.0.0.1:55437`, with `vector` and `pg_trgm`
   installed in `template1`. Create a non-superuser `league_load` with LOGIN, CREATEDB and access
   to `postgres`. Keep its privileges and storage separate from the deployed database.
3. In a clean shell supply only `DEPLOY_TARGET=staging`, `LOAD_PGPASSWORD`, `LOAD_R2_ACCOUNT_ID`,
   `LOAD_R2_ACCESS_KEY_ID` and `LOAD_R2_SECRET_ACCESS_KEY` from protected operator configuration.
   Leave normal API, database and provider settings unset. From the repo root, at the approved time:
   `flock /tmp/gdgoc-heavy.lock bun --no-env-file tools/league-load.ts staging <id>`.
4. Allow an hour plus setup and cleanup. The script seeds 2,000 synthetic two-person teams across
   three tracks with registration and document records. Files use synthetic signatures and bytes,
   60–100% of the profile (10 MiB proposal, 5 MiB poster, 20 MiB total for business). 400 teams
   start in the first half, 1,000 in the next 25 minutes and 600 in the last five. At most 64 teams
   run concurrently. Only this API has the synthetic closing time. No external accounts or payments.
5. Save the JSON report: attempts, receipts, errors by phase/status, p50/p95/p99 and maxima for
   request, PUT, confirm, save, pending verification, start lag and successful team-to-receipt times
   (ms). Pending saves wait for an actual receipt for up to ten minutes. Every two seconds
   it samples API RSS (MiB), CPU (% of one core), database transactions and block reads per second,
   active backends and lock waiters. Nonzero exit means failure, interruption or missing receipts.
6. Use SIGINT or SIGTERM once to stop, then allow cleanup. Verify the empty-bucket and dropped-DB
   confirmation. After a crash or incomplete cleanup, stop the private process, verify the run ID,
   and remove only `league_load_<id>` and its dedicated bucket. Revoke the key and retire the empty
   bucket and disposable cluster. Never run cleanup against application buckets or databases.

## Client IP monitor

Optional production-only operator install. The timer runs a separate Bun process once a minute, without
catch-up. It never calls the API or worker. Use PostgreSQL 17 `psql` and the Bun installation above.
Create `~/credentials/gdgoc-api/client-ips.env` (0600, parent 0700) **outside** the build:

- Copy `PGHOST`, `PGPORT` (default 5432), `PGUSER`, `PGDATABASE` and the absolute `PGPASSFILE` path
  from the [read-only dump configuration](BACKUPS.md). Keep the password file mode 0600.
- Set `CF_ZONE_ID` for `gdgocipb.com` and `CLOUDFLARE_ANALYTICS_TOKEN` with Zone Analytics Read for that zone only.
- Use a dedicated, private HTTPS `KUMA_PUSH_URL` from a Push monitor. Allow at least 90 seconds for a
  missed heartbeat. The URL and message travel in the request target: suppress access logs for the push
  endpoint, restrict monitor history and notifications to operators and never publish it on a status page.
  The collector does not journal addresses or request URLs. Do not reuse the backup monitor or runtime file.

From a reviewed checkout, as the operator:

```bash
install -Dm600 deploy/client-ips.ts ~/.local/bin/gdgoc-api-client-ips.ts
install -Dm644 -t ~/.config/systemd/user deploy/gdgoc-api-client-ips.{service,timer}
systemctl --user daemon-reload
systemctl --user start gdgoc-api-client-ips.service
# Confirm both sources in private Kuma and check database cost before enabling:
systemctl --user enable --now gdgoc-api-client-ips.timer
```

The message is limited to 250 characters. Alert thresholds are nonnegative integers in the same file:

| Setting | Default down condition |
| --- | --- |
| `IP_REQUEST_THRESHOLD` | More than 500 requests from one IP to one of www, league or api in five minutes |
| `AUTH_LIMIT` | At least 60 on one auth IP/path key updated in the last minute |
| `EDGE_EVENT_THRESHOLD` | More than 300 total HTTP 429s plus blocked or challenged requests in five minutes |

The leading five-minute totals include `scans blocked N` for requests matching the zone's custom WAF
rules (`firewallCustom`). These are informational only: they never enter the top IPs, per-client 429s
or either Cloudflare alert threshold. Auth counters are independent.

Cloudflare counts are adaptive estimates. The combined threshold adds the remaining 429 and security
totals even if an event appears in both. Per-client 429s appear only for matching top groups.
A Cloudflare timeout (10 seconds) or error reports `Cloudflare unavailable` and still evaluates auth.
A failed database read or rejected push fails the service; check for a missing heartbeat.
No automatic blocking or rate-limit changes.

The single read-only query returns the 20 highest active counters. Better Auth may group IPv6 addresses
by subnet. Exempt routes such as `/sign-in/social` have no counter; unrecognized paths display as `/other`.
The table has no time index: the result limit does not bound rows scanned. The query disables parallel
workers and times out after two seconds. Check `gdgoc-api-client-ips` in PostgreSQL before enabling
on a large table. The unit CPU quota does not apply to PostgreSQL. Stop collection with
`systemctl --user disable --now gdgoc-api-client-ips.timer`.
