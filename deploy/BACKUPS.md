# PostgreSQL backup and recovery templates

The operator still needs to provision the database, private R2 destination and Kuma monitors, then
verify a restore from R2. These templates use PostgreSQL 17 and rclone. No backup service is configured
by a pull request.

## Host layout

Use an isolated PostgreSQL account and database per environment. The sample user unit assumes PostgreSQL
17 binaries in `/usr/lib/postgresql/17/bin`, an initialized `~/gdgoc-api/pgdata` with private permissions,
SCRAM authentication and loopback access. Use the distribution unit instead where appropriate, adjusting
the archive command to the PostgreSQL account's own paths. Only one unit may own a data directory.
Install pgvector, pg_trgm, Bun and rclone before validating the templates. Keep all backup files and
credentials outside any application build.

Install `backup.ts` as `~/.local/bin/gdgoc-api-backup.ts` for the account running these units.
Under that account's `~/credentials/gdgoc-api/` (0700), create these 0600 files with absolute paths.

| File | Values |
| --- | --- |
| `archive.env` | `RCLONE_CONFIG` pointing to a private rclone configuration and `GDGOC_BACKUP_REMOTE` in `remote:bucket/cluster-id` form. Use a new prefix for each environment and newly initialized cluster. |
| `dump.env` | `PGHOST`, `PGUSER`, `PGDATABASE`, `PGPASSFILE` for a logical dump role with read access to all required schemas, and `KUMA_PUSH_URL` for the nightly monitor. |
| `base.env` | The same variables with a replication role, a password entry for replication and a dedicated weekly monitor URL. Restrict replication in pg_hba.conf to the local host. |

Configure an R2 S3 remote in the existing backup account, scoped to a dedicated backup bucket.
Use separate application and backup credentials. Keep protected copies of the host configuration,
role definitions and recovery credentials separately. They are needed even if the database host is lost.
Set access controls, retention, encryption and storage budgets before the first upload.

## Scheduling and monitoring

- Review and include `archive.conf` from the host's PostgreSQL configuration. Restart under operator control.
  The archive command expects PostgreSQL's relative `pg_wal/%f` path. A failed immutable upload exits nonzero
  so PostgreSQL retries. Monitor `pg_stat_archiver`, archive freshness and free disk independently. A stuck
  archive can fill the host. The five-minute timeout also affects storage use on a quiet database.
- Install the backup service template and two timers in the operator's user manager. Verify that environment
  files, PATH and the PostgreSQL unit match the host. Run each service on an isolated staging fixture before
  enabling timers. The nightly logical snapshot is scheduled at 19:00 UTC. The physical base backup runs
  Sundays at 22:00 UTC and needs two available WAL senders. Provide temporary disk space for complete backups.
  On boot, catch-up jobs wait for local PostgreSQL readiness (up to 60 probes with two-second timeouts
  and two-second intervals). After extended recovery, rerun any missed job and verify its completion marker.
- Each run uploads to a unique prefix. Only a final `complete` marker qualifies it for restore. A successful
  upload triggers its Kuma heartbeat. A push needs HTTP success and JSON `{"ok":true}`; a rejected push
  fails the job but does not remove the completed backup. Allow for runtime when alerting on a missed push.
  Retain the base backup and every WAL segment and timeline history file needed through each recovery target.
  A logical dump alone cannot start WAL replay.

## Local smoke test

Run `bash deploy/rehearse-local.sh` unprivileged on Linux with the repository dependencies installed,
Bun and the complete PostgreSQL 17 toolchain on PATH, and `pg_trgm` available. Install pgvector to
exercise the application migrations; otherwise the script explicitly reports a fixture-only rehearsal.
The script initializes private Unix-socket clusters and uses the backup helper for all three operations,
substituting local copies for rclone. It uses 1 MiB WAL segments to keep the fixture small. No arguments
means a local round trip with automatic cleanup. No systemd, monitor or object storage calls are made.

## Synthetic R2 relay

Use a private, trusted host and the same checkout and PG17 binaries for both phases. The PGDATA, WAL and
dump must originate **only** from this script. A physical backup can execute code. This is not a general
importer: never accept an outside run directory, checksums or tar files, or let another user write here.

1. Run `bash deploy/rehearse-local.sh prepare` with no credentials. Scratch defaults to `/tmp`; set
   `TMPDIR=/dev/shm` only if enough memory is free. Record the printed run directory (`RUN`), extension
   versions, migration count if present and target LSN. The script stops and removes the source cluster.
2. In a separate authorized session, choose a new private synthetic-only R2 prefix. Upload **every file**
   under `RUN/upload` by relative path, including both `complete` objects, `cluster/backup_manifest`, all
   `wal/` files and `SHA256SUMS`. Publish completion markers last. Keep `RUN/pinned`, `RUN/schema` and
   `RUN/target` local. Do not upload the run directory itself. Record object keys, count and byte total.
3. Fetch those same keys from R2 into the **empty** `RUN/download`, preserving paths below the prefix.
   Create private parent directories; do not copy or link from `upload`. Do not replace local evidence
   with downloaded data. Use only the expected keys, not arbitrary names from a bucket listing.
4. Back in the credential-free session run `bash deploy/rehearse-local.sh restore \"$RUN\"`. It compares
   all file names and SHA-256 hashes to the original local inventory, checks the returned manifest and
   markers, restores the logical snapshot into a fresh cluster, and runs `pg_verifybackup` before replay.
   It checks schema evidence twice, one snapshot row and two rows at the exact named pause LSN, excluding
   the later transaction. Record timings (excluding transfer), then dispose of both copies and the private
   run directory per policy. Interrupted prepares can also leave a private run directory to remove.

This proves recovery of the relayed bytes, not production credentials, scheduling, retention, rclone,
Kuma, real cluster size, tablespaces, timeline changes or recovery to an arbitrary wall-clock instant.

## Rehearsal gate for #17

On an isolated host using temporary storage and read-only backup access, disable outbound application
traffic, deployments, workers and archive uploads. Do not attach the restored database to a running app.

1. Pick a completed `dump/` prefix. Download `database.dump` from R2, inspect the archive with
   `pg_restore --list` and restore to a new, empty PostgreSQL 17 database with the required extensions
   available. Use `--exit-on-error --no-owner --no-privileges` for a disposable validation database.
   Compare migration count, representative synthetic markers, row totals and extension versions.
2. Separately select a completed `base/` prefix and an agreed recovery timestamp after that base.
   Download the cluster tar files and the required WAL and history files. Extract into fresh private
   directories, including the streamed WAL tar in `pg_wal`. Map any additional tablespaces to isolated
   locations. Review the restored configuration and remove all production connections before startup.
3. Configure a local-only `restore_command` sourcing the downloaded files, set `recovery_target_time`,
   create `recovery.signal`, disable archiving and start on a private socket with a distinct port.
   Check recovery reached the target and verify known before/after markers. Leave the live cluster untouched.
4. Record the chosen backup identifiers, target and achieved recovery times, elapsed restore time,
   verification results and outstanding issues without credentials or personal records. Dispose of rehearsal
   files under the operator's retention policy. Keep #17 open until this evidence exists.
