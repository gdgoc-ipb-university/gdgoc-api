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
  local result reply now
  result=$(convex run cutover:status '{}' | {
    # Read to EOF before sampling the clock. Never strip a NUL from a reply.
    if IFS= read -r -d '' reply; then exit 1; fi
    now=$(date +%s) || exit 1
    python3 -I tools/cutover/status.py "$target" "$release" "$cycle" "$action" "$phase" \
      "$armed" "$held" "$storage" "$closed" "$proof" "$now" <<<"$reply"
  })
  read -r current observed_armed observed_held observed_storage observed_closed drained observed_evidence <<<"$result"
  # The validator checks the whole chain and exact values. Also require the
  # right side of each write at the call site, not just a plausible receipt.
  if [[ $observed_evidence != - ]]; then stamped=certified
  elif [[ $observed_closed != null ]]; then stamped=closed
  elif [[ $observed_held != null ]]; then stamped=held
  elif [[ $observed_armed != null ]]; then stamped=armed
  else stamped=fresh; fi
}

backend() {
  backend_state
  [[ $current == "$1" && $stamped == "$2" ]]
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
  switch_window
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
  switch_window
  pg pause
  stop_unit gdgoc-api.service
  # The API could have queued one-offs during the switch, before worker startup.
  if [[ $phase != abort-* && $phase != thaw-* && $phase != fenced && $phase != importing && $phase != restoring ]]; then
    switch_window
    unit start gdgoc-api-worker.service
    writer gdgoc-api-worker.service
    stop_worker
    if [[ $phase == writers || $phase == applying ]]; then checkpoint fenced "$base"; else checkpoint "abort-$phase" T0; fi
  else
    stop_unit gdgoc-api-worker.service
  fi
  step 'revoke runtime login and verify exclusive database access'
  switch_window
  pg fence
  pg verify
}

health() {
  curl -qfsS --max-time 5 "${1}/health" | jq -e '.ok == true'
}

manifest() {
  local numbers
  numbers=$(bun tools/migration/reverse-manifest.ts "$@")
  [[ $numbers == "$CONVEX_TABLE_NUMBERS" ]]
}

frozen_manifest() {
  manifest "$1" "$target" "$release" "$cycle" "$armed" "$held" "$storage" "$closed" "$proof"
}

snapshot() {
  [[ ! -e $1 ]]
  convex export --include-file-storage --path "$1"
  unzip -tqq "$1"
  frozen_manifest "$1"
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
