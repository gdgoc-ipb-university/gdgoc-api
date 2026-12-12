# API and worker release units

These are operator templates for #17. Installing them and verifying each host are separate steps.
The production cutover still depends on E20. The timer must remain off until the host is ready for that branch.

| Host | `DEPLOY_TARGET` | Branch | Frontend |
| --- | --- | --- | --- |
| Evergarden OCI | `staging` | `main` | Tsukuru, `www.gdgocipb.space` |
| aws-dev | `production` | `release` | `www.gdgocipb.com` and `league.gdgocipb.com` |

## Host prerequisites

Use one unprivileged running account per host with systemd user services enabled at boot. Install the Bun
version pinned in package.json at `~/.bun/bin/bun`, plus Git, tar, flock and systemd-notify. Keep an initialized
PostgreSQL 17 service on loopback on the same host, with pgvector and pg_trgm available. Precreate extensions
as the database administrator where the application role cannot. Allow that role to apply migrations and
manage the pg-boss schema. Give staging its own database, private buckets and service credentials.

- Create `~/gdgoc-api/repo.git` as a bare clone with read-only origin access to this repository. Configure its
  deploy key under `~/credentials/gdgoc-api/`. Verify GitHub's host key independently. The script fetches only
  the selected branch, never pushes and never merges.
- Create `~/.config/gdgoc-api/target.env` with exactly one assignment, such as `DEPLOY_TARGET=staging`.
  Create `~/credentials/gdgoc-api/runtime.env` with the [runtime variables](../README.md#environment-variables)
  for the API and worker in systemd EnvironmentFile syntax. Keep the credentials directory mode 0700 and
  files 0600. Set `INCIDENT_WEBHOOK_URL` for incident notifications. Keep `DISCORD_ROLE_IDS` unset on staging.
- Both processes need the same `MEMBER_PHOTOS_BUCKET`, `LEAGUE_SUBMISSIONS_BUCKET`,
  `ASSIGNMENT_SUBMISSIONS_BUCKET` and R2 credentials. Scope the application token to these private buckets
  for reads, uploads and cleanup. Permit browser PUT with Content-Type from the corresponding frontend
  origins. Keep backup credentials separate.
- Install `deploy.ts` at `~/.local/bin/gdgoc-api-deploy.ts` and the service and timer files in
  `~/.config/systemd/user/`. Refresh these copies together when the templates change. The build supplies
  `migrate.ts` and `target.ts`. The API and worker also check the target before every start.
  Reload the user manager, start `gdgoc-api-deploy.service` once and check the journal, the API's local
  `/health` and worker readiness. Enable both services at boot after that first successful deployment.
  Enable and start `gdgoc-api-deploy.timer` only after testing a failed build on staging.
- The tunnel operator maps the appropriate hostname to the local port (default 3340). Production's
  hostname is `api.gdgocipb.com`. Check cookie scope, trusted origins and WebSocket upgrades from each
  frontend before switching traffic. This repository changes no tunnel or DNS configuration.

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
