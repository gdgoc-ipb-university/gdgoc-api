# shellcheck shell=bash
unit() { systemctl --user "$@"; }
pg() { bun tools/cutover/pg.ts "$1"; }
writer() {
  local pid
  unit is-active --quiet "$1"
  pid=$(unit show -p MainPID --value "$1")
  bun tools/cutover/pg.ts writer "$pid"
}
web() {
  ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 "$host" \
    bash -seu -- "$target" "$1" "$release" "$old" "$new" <tools/cutover/web.sh
}
convex() { (cd "$state/cli" && ./node_modules/.bin/convex "$@"); }

# One RPC, one validated state. No output, multiple replies and RPC errors all fail.
backend_state() {
  convex run cutover:status '{}' | jq -ers --arg target "$target" --arg revision "$release" '
    select(length == 1) | .[0] |
    select(.target == $target and .revision == $revision and .cronGuard == true) |
    if .mode == "live" and .cronsPaused == false then "live"
    elif .mode == "live" and .cronsPaused == true then "paused"
    elif .mode == "frozen" and .cronsPaused == true and .authFrozen == true and
      .legacyFrozen == true and .storageFrozen == true and .drained == true then "frozen"
    else empty end'
}

backend() {
  local actual
  actual=$(backend_state) || return 1
  [[ $actual == "$1" ]]
}

pause() {
  local actual
  convex env set CRONS_PAUSED "$1"
  actual=$(convex env get CRONS_PAUSED)
  [[ $actual == "$1" ]]
}

push() { bun tools/cutover/push.ts "$1" "$state/$2.json" "${!2}"; }

stop_unit() {
  local active enabled
  unit disable --now "$1"
  active=$(unit show -p ActiveState --value "$1")
  enabled=$(unit show -p UnitFileState --value "$1")
  [[ $active == inactive && $enabled == disabled ]]
}

stop_worker() {
  step 'drain pending jobs including one-offs'
  pg drain
  step 'stop worker across reboots and verify no active jobs'
  stop_unit gdgoc-api-worker.service
  pg stopped
}

fence() {
  step 'pause scheduled work and stop API across reboots'
  pg pause
  stop_unit gdgoc-api.service
  # The API could have queued one-offs during the switch, before worker startup.
  if [[ $phase == writers || $phase == applying || $phase == freezing ]]; then
    unit start gdgoc-api-worker.service
    writer gdgoc-api-worker.service
    stop_worker
    if [[ $phase == freezing ]]; then checkpoint aborting T0; else checkpoint fenced "$base"; fi
  else
    stop_unit gdgoc-api-worker.service
  fi
  step 'revoke runtime login and verify exclusive database access'
  pg fence
  pg verify
}

health() {
  curl -qfsS --max-time 5 "${1}/health" | jq -e '.ok == true'
}

manifest() {
  local numbers
  numbers=$(bun tools/migration/reverse-manifest.ts "$1")
  [[ $numbers == "$CONVEX_TABLE_NUMBERS" ]]
}

snapshot() {
  [[ ! -e $1 ]]
  convex export --include-file-storage --path "$1"
  unzip -tqq "$1"
  manifest "$1"
}

idle_imports() {
  # Convex 1.46's CLI uses the admin query protocol here, not `convex run`.
  (cd "$state/cli" && bun -e '
    import { ConvexHttpClient } from "convex/browser";
    const client = new ConvexHttpClient(process.env.CUTOVER_CONVEX, {logger:false});
    client.setAdminAuth(process.env.CONVEX_DEPLOY_KEY || process.env.CONVEX_SELF_HOSTED_ADMIN_KEY);
    const imports = await client.query("_system/cli/queryImport:list", {});
    if (!Array.isArray(imports) || imports.some(i => !["completed","failed"].includes(i.state.state))) process.exit(1);
  ')
}
