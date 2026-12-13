#!/usr/bin/env bash
# PostgreSQL 17 rehearsal. Only restore our own pinned synthetic artifacts, never arbitrary backups.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
[[ "$(pg_config --version)" == "PostgreSQL 17."* ]] || { echo "Use PostgreSQL 17 binaries" >&2; exit 1; }
case ${TMPDIR:-/tmp} in /tmp|/dev/shm) scratch=${TMPDIR:-/tmp} ;; *) echo 'Use /tmp or /dev/shm' >&2; exit 1 ;; esac
fixture=$(mktemp -d "$scratch/gdgoc-pitr.XXXXXXXX")
unset "${!PG@}" DATABASE_URL
export PGHOST="$fixture" PGPORT=57941 PGUSER=gdgoc PGDATABASE=postgres HOME="$fixture" TMPDIR="$fixture" LC_ALL=C
stop() { pg_ctl -D "$fixture/$1" -m fast -t 30 stop >/dev/null; }
cleanup_fixture() {
  for cluster in source logical restored; do
    if [[ -f "$fixture/$cluster/postmaster.pid" ]]; then stop "$cluster" || return; fi
  done
  rm -rf -- "$fixture"
}
trap cleanup_fixture EXIT
start() {
  env -i PATH="$PATH" HOME="$HOME" PGHOST="$PGHOST" PGPORT="$PGPORT" SPOOL="${SPOOL:-}" \
    pg_ctl -D "$fixture/$1" -l "$fixture/log" -o "-F -h '' -k '$fixture' -p $PGPORT" -t 30 start >/dev/null
}
init() { initdb -D "$fixture/$1" -U gdgoc -A trust --locale=C -E UTF8 --wal-segsize=1 >/dev/null; }
sql() { psql -XqAtw -v ON_ERROR_STOP=1 -c "$1"; }

# Compare fresh inventories rather than feeding downloaded paths to sha256sum -c.
inventory() (
  cd "$1"
  [[ -z $(find . ! -type d ! \( -type f -links 1 \) -print -quit) ]] || exit 1
  find . -type f ! -path ./SHA256SUMS -print0 | sort -z | xargs -0 -r sha256sum
)

schema() {
  sql "select extname, extversion from pg_extension where extname in ('pg_trgm','vector') order by 1"
  if [[ $(sql "select to_regclass('drizzle.__drizzle_migrations') is not null") == t ]]; then
    sql "select 'migrations', count(*) from drizzle.__drizzle_migrations"
  fi
}

prepare() {
  export SPOOL="$run/upload"
  mkdir "$SPOOL" "$run/download"
  ln -s "$PWD/deploy" "$fixture/deploy"
  init source
  cat >"$fixture/source/postgresql.auto.conf" <<'CONF'
archive_mode = on
archive_command = 'bun --no-env-file --no-install ../deploy/rehearse.ts archive "%p" "%f"'
CONF
  start source
  sql 'create extension pg_trgm; create table fixture (n integer primary key); insert into fixture values (1)'
  local mode=plain segment
  if [[ $(sql "select exists(select from pg_available_extensions where name='vector')") == t ]]; then
    mode=migrate
  else
    echo 'pgvector unavailable: fixture only, no application migrations' >&2
  fi
  env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" PGHOST="$PGHOST" PGPORT="$PGPORT" PGUSER="$PGUSER" \
    PGDATABASE="$PGDATABASE" SPOOL="$SPOOL" bun --no-env-file --no-install deploy/rehearse.ts snapshot "$mode"
  schema >"$run/schema"
  sql 'insert into fixture values (2)'
  sql "select pg_create_restore_point('known_marker')" >"$run/target"
  sql 'insert into fixture values (3)'
  [[ $(sql 'select count(*) from fixture') == 3 ]]
  segment=$(sql 'select pg_walfile_name(pg_current_wal_lsn())')
  sql 'select pg_switch_wal()' >/dev/null
  for attempt in {1..150}; do [[ -f "$SPOOL/wal/$segment" ]] && break; sleep 0.1; done
  [[ -f "$SPOOL/wal/$segment" ]] || { echo 'Archive timed out' >&2; exit 1; }
  stop source
  rm -rf -- "$fixture/source"
  inventory "$SPOOL" >"$run/pinned"
  cp "$run/pinned" "$SPOOL/SHA256SUMS"
  cat "$run/schema"
  echo "Synthetic source removed; source rows=3; target known_marker LSN=$(<"$run/target")"
}

verify_schema() {
  schema >"$fixture/schema"
  cmp -s "$run/schema" "$fixture/schema" || { echo 'Schema evidence differs' >&2; exit 1; }
}
restore() {
  local input=$1 kind prefix cluster started=$SECONDS
  [[ -d $input && ! -L $input ]]
  inventory "$input" >"$fixture/received"
  cmp -s "$run/pinned" "$fixture/received" && cmp -s "$run/pinned" "$input/SHA256SUMS" || {
    echo 'Artifact inventory or checksum mismatch' >&2; exit 1;
  }
  cd "$input"
  for kind in dump base; do
    for prefix in "$kind"/*; do
      printf '%s\n' "$prefix" | cmp -s - "$prefix/complete" || { echo "Invalid $kind marker" >&2; exit 1; }
    done
  done
  echo 'Both completion markers and pinned checksums verified'
  init logical
  start logical
  pg_restore --exit-on-error --no-owner --no-privileges --dbname postgres dump/*/database.dump
  verify_schema
  [[ $(sql 'select count(*) = 1 and min(n) = 1 from fixture') == t ]]
  stop logical
  echo "Logical restore passed; rows=1; elapsed=$((SECONDS-started))s"

  started=$SECONDS
  cluster=(base/*/cluster)
  mkdir "$fixture/restored"
  tar -xzf "$cluster/base.tar.gz" -C "$fixture/restored"
  tar -xzf "$cluster/pg_wal.tar.gz" -C "$fixture/restored/pg_wal"
  pg_verifybackup -m "$cluster/backup_manifest" "$fixture/restored"
  cat >"$fixture/restored/postgresql.auto.conf" <<CONF
archive_mode = off
restore_command = 'cp "$input/wal/%f" "%p"'
recovery_target_name = 'known_marker'
recovery_target_action = 'pause'
CONF
  touch "$fixture/restored/recovery.signal"
  export PGPORT=57942
  start restored
  for attempt in {1..100}; do [[ $(sql 'select pg_get_wal_replay_pause_state()') == paused ]] && break; sleep 0.1; done
  [[ $(sql 'select pg_get_wal_replay_pause_state()') == paused ]]
  [[ $(sql 'select pg_last_wal_replay_lsn()') == "$(<"$run/target")" ]]
  verify_schema
  [[ $(sql 'select array_agg(n order by n) = array[1,2] from fixture') == t ]]
  cat "$run/schema"
  echo "PITR paused at known_marker LSN=$(<"$run/target"); rows=2; after-marker excluded; elapsed=$((SECONDS-started))s"
}

case "$#:${1:-}" in
  0:) run=$fixture; prepare; restore "$run/upload" ;;
  1:prepare)
    run=$(mktemp -d "$scratch/gdgoc-relay.XXXXXXXX")
    prepare
    echo "Upload contents of $run/upload; download into $run/download"
    ;;
  2:restore)
    run=$2
    [[ $run =~ ^(/tmp|/dev/shm)/gdgoc-relay\.[a-zA-Z0-9]{8}$ && ! -L $run && -O $run && $(stat -c %a "$run") == 700 ]]
    restore "$run/download"
    ;;
  *) echo "Usage: $0 [prepare | restore RUN]" >&2; exit 1 ;;
esac
