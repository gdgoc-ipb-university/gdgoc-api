#!/usr/bin/env bash
# Run on the API host, using the reviewed current build, never from a developer checkout.
set +x
set -euo pipefail
umask 077
exec 3>&2 >/dev/null 2>&1 </dev/null
step() { label=$1; printf 'cutover: %s\n' "$label" >&3; }
trap 'rc=$?; if ((rc)); then printf "cutover stopped: %s; inspect journal before recovery\n" "$label" >&3; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
step 'lock API deployment and validate invocation'
root=$HOME/gdgoc-api state=$HOME/gdgoc-api/cutover
cd "$(dirname "$0")/.."
[[ $PWD -ef $root/current && $# == 1 ]]
action=$1
[[ $action == switch || $action == rollback ]]
exec 9>"$root/deploy.lock"
flock -n 9
source tools/cutover/guard.sh
source tools/cutover/control.sh
source tools/cutover/route.sh
source tools/cutover/transfer.sh

# Write ahead of each ambiguous external operation. A signal never starts a compensating write.
checkpoint() {
  phase=$1 base=$2
  printf '%s %s %s\n' "$binding" "$phase" "$base" >"$state/next"
  sync -f "$state"
  mv -T "$state/next" "$state/journal"
  sync -f "$state"
}

step 'validate host, credentials, reviewed plan and writer configuration'
plan
if [[ $action == switch ]]; then
  [[ ! -e $state/journal && ! -e $state/T1.zip && ! -e $state/reconciled ]]
  check=check
else
  read -r saved phase base <"$state/journal"
  [[ $saved == "$binding" && $phase =~ ^(freezing|aborting|writers|applying|fenced|importing|restoring)$ && $base =~ ^(T0|T1|unknown)$ ]]
  check=inspect
fi
step 'require fresh action-specific approval'
authorize
step 'check CLI, artifacts, locks, deploy timers and native archive'
for tool in python3 unzip bun ssh jq curl sync systemctl; do command -v "$tool"; done
[[ -x $state/cli/node_modules/.bin/convex && ! -e $state/cli/.env && ! -e $state/cli/.env.local ]]
for file in reverse-delta apply-delta delta migration/reverse-manifest migration/reverse-download; do [[ -f tools/$file.ts ]]; done
[[ $(digest "$state/T0.zip") == "$t0" ]]
manifest "$state/T0.zip"
push check frozen
push check live
active=$(unit show -p ActiveState --value gdgoc-api-deploy.timer)
enabled=$(unit show -p UnitFileState --value gdgoc-api-deploy.timer)
[[ $active == inactive && $enabled == disabled ]]
web "$check"
route "$check"
if [[ $action == switch ]]; then
  step 'verify paused candidate, API health and live Convex cron guard'
  pg ready
  writer gdgoc-api.service
  writer gdgoc-api-worker.service
  health "$API_URL"
  backend live false
  idle_imports
  forward
else
  rollback
fi
step 'complete'
