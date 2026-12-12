#!/usr/bin/env bash
# Optional PostgreSQL 17 rehearsal with temporary data and Unix sockets only.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
[[ "$(pg_config --version)" == "PostgreSQL 17."* ]] || { echo "Use PostgreSQL 17 binaries" >&2; exit 1; }
fixture=$(mktemp -d /tmp/gdgoc-pitr.XXXXXXXX)
export FIXTURE="$fixture" PGHOST="$fixture" PGPORT=57941 PGUSER=gdgoc PGDATABASE=postgres HOME="$fixture"
unset PGSERVICE PGSERVICEFILE PGPASSWORD PGOPTIONS PGHOSTADDR
cleanup_fixture() {
  for cluster in source restored; do
    if [[ -f "$fixture/$cluster/postmaster.pid" ]]; then
      pg_ctl -D "$fixture/$cluster" -m immediate stop >/dev/null || return
    fi
  done
  if [[ "$fixture" == /tmp/gdgoc-pitr.???????? ]]; then rm -rf -- "$fixture"; fi
}
trap cleanup_fixture EXIT
mkdir "$fixture/wal" "$fixture/restored"
initdb -D "$fixture/source" -U gdgoc -A trust --locale=C -E UTF8 >/dev/null
cat >"$fixture/source/postgresql.auto.conf" <<CONF
listen_addresses = ''
unix_socket_directories = '$fixture'
port = 57941
archive_mode = on
archive_command = 'cp "%p" "$fixture/wal/%f"'
CONF
pg_ctl -D "$fixture/source" -l "$fixture/log" -o "-F" start
fixture_sql() { psql -Xv ON_ERROR_STOP=1 -Atc "$1"; }
fixture_sql "create table fixture (n integer primary key); insert into fixture values (1)"

# Exercise both backup commands. Substitute local copies for R2 and omit the Kuma heartbeat.
bun --no-env-file - <<'BUN'
import { backup } from "./deploy/backup";
import { cp } from "node:fs/promises";
const dir = process.env.FIXTURE;
for (const kind of ["dump", "base"]) await backup(kind, {
  destination: "stub:local-bucket/fixture",
  async run(args) {
    if (args[0] === "rclone") {
      if (!args.at(-1).endsWith("/complete")) await cp(args.at(-2), dir + "/" + kind, { recursive: true });
      return;
    }
    if (args[0] === "pg_basebackup") args.push("--checkpoint=fast");
    if (await Bun.spawn(args, { stderr: "inherit", stdout: "ignore" }).exited) throw new Error(args[0] + " failed");
  },
  async success() {},
});
BUN
fixture_sql "create database restored_dump"
pg_restore --exit-on-error --dbname restored_dump "$fixture/dump"
[[ "$(PGDATABASE=restored_dump fixture_sql 'select n from fixture')" == 1 ]]
echo "Logical restore passed"
fixture_sql 'insert into fixture values (2)'
fixture_sql "select pg_create_restore_point('known_marker')"
fixture_sql 'insert into fixture values (3)'
segment=$(fixture_sql "select pg_walfile_name(pg_current_wal_lsn())")
fixture_sql 'select pg_switch_wal()'
for attempt in {1..100}; do [[ -f "$fixture/wal/$segment" ]] && break; sleep 0.1; done
[[ -f "$fixture/wal/$segment" ]]
pg_ctl -D "$fixture/source" -m fast stop

tar -xzf "$fixture/base/base.tar.gz" -C "$fixture/restored"
tar -xzf "$fixture/base/pg_wal.tar.gz" -C "$fixture/restored/pg_wal"
cat >"$fixture/restored/postgresql.auto.conf" <<CONF
listen_addresses = ''
unix_socket_directories = '$fixture'
port = 57942
archive_mode = off
restore_command = 'cp "$fixture/wal/%f" "%p"'
recovery_target_name = 'known_marker'
recovery_target_action = 'pause'
CONF
touch "$fixture/restored/recovery.signal"
export PGPORT=57942
pg_ctl -D "$fixture/restored" -l "$fixture/log" -o "-F" -t 30 start
for attempt in {1..100}; do [[ "$(fixture_sql 'select pg_is_wal_replay_paused()')" == t ]] && break; sleep 0.1; done
[[ "$(fixture_sql 'select pg_is_wal_replay_paused()')" == t ]]
[[ "$(fixture_sql "select string_agg(n::text, ',' order by n) from fixture")" == "1,2" ]]
echo "WAL replay restored markers 1 and 2 and excluded marker 3"
