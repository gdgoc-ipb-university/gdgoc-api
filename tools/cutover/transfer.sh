# shellcheck shell=bash
prepare() {
  case $action in
    hold)
      step 'verify payment hold; stop issuing upload capabilities'
      backend live
      checkpoint holding T0
      switch_window
      push push holding
      backend holding
      [[ $observed_held == null ]]
      switch_window
      convex run cutover:hold '{}'
      backend holding
      [[ $observed_held != null ]]
      held=$observed_held
      checkpoint held T0 ;;
    prepare)
      step 'verify upload hold and payment clearance before closing ingress'
      backend holding
      (( $(date +%s) * 1000 >= held + 65 * 60000 ))
      checkpoint preparing T0
      switch_window
      push push preparing
      backend preparing
      [[ $observed_closed == null ]]
      switch_window
      convex run cutover:begin '{}'
      backend preparing
      [[ $observed_closed != null ]]
      closed=$observed_closed
      checkpoint prepared T0 ;;
    certify)
      step 'bind reviewed external evidence and verify drain'
      backend preparing
      local now
      now=$(date +%s)
      (( now * 1000 >= held + 105 * 60000 && now * 1000 >= closed + 40 * 60000 ))
      proof=$approved_proof
      checkpoint certifying T0
      switch_window
      convex run cutover:certify "{\"cycle\":\"$cycle\",\"evidence\":\"$proof\"}"
      backend preparing
      [[ $drained == true ]]
      checkpoint certified T0 ;;
  esac
}

forward() {
  step 'verify certified preparation before pausing Convex crons'
  backend preparing
  checkpoint freezing T0
  switch_window
  pause true
  backend preparing-paused
  step 'install reviewed frozen bundle; verify auth, legacy, storage and drain barriers'
  switch_window
  push push frozen
  backend frozen
  stop_worker
  backend frozen
  switch_window
  checkpoint writers T0
  step 'switch HTTP actions with API available for webhooks'
  route elysia
  health "$CUTOVER_SITE"
  step 'activate prebuilt Elysia frontend and check both hosts'
  backend frozen
  switch_window
  web elysia
  step 'export frozen T1 with files and verify native ID inventory'
  backend frozen
  snapshot "$state/T1.zip"
  digest "$state/T1.zip" >"$state/T1.sha256"
  backend frozen
  step 'reconcile T0 to T1 against concurrent API writes'
  checkpoint applying unknown
  if bun tools/apply-delta.ts "$state/T0.zip" "$state/T1.zip" --apply; then
    checkpoint writers T1
  else
    # Only a reported conflict proves the apply transaction didn't commit.
    rc=$?
    if ((rc == 2)); then checkpoint writers T0; fi
    return "$rc"
  fi
  step 'start worker and resume schedules'
  backend frozen
  unit enable --now gdgoc-api-worker.service
  writer gdgoc-api-worker.service
  backend frozen
  pg resume
  step 'smoke pages, session, bot, unsigned webhook, payment and live subscription'
  bun tools/cutover/smoke.ts elysia
}

reverse() {
  if [[ $base == unknown ]]; then
    step 'require audited commit resolution before choosing a common baseline'
    private "$state/reconciled" 600
    read -r decision base hash <"$state/reconciled"
    [[ $decision == "$binding" && $base =~ ^T[01]$ && $hash == "$(digest "$state/T1.zip")" ]]
    checkpoint fenced "$base"
  fi
  if [[ $base == T1 ]]; then [[ $(digest "$state/T1.zip") == "$(<"$state/T1.sha256")" ]]; fi
  if [[ $phase == importing ]]; then
    step 'resolve interrupted import against saved input and output'
    local prior before expected
    read -r prior before expected <"$state/pending"
    [[ $prior =~ ^attempt\.[a-zA-Z0-9]{8}$ ]]
    [[ $(digest "$state/$prior/TARGET.zip") == "$before" && $(digest "$state/$prior/OUT.zip") == "$expected" ]]
    backend frozen
    idle_imports
    snapshot "$attempt/recovery.zip"
    if python3 -I tools/cutover/verify.py "$state/$prior/OUT.zip" "$attempt/recovery.zip"; then
      pg verify
      backend frozen
      checkpoint restoring "$base"
      restore frozen
      return
    fi
    # An indeterminate or partial replacement must never become a new baseline.
    python3 -I tools/cutover/verify.py "$state/$prior/TARGET.zip" "$attempt/recovery.zip"
    checkpoint fenced "$base"
  fi
  step 'mirror new uploads under the database fence'
  export ROLLBACK_FILES=$attempt/files
  mkdir -m 700 "$ROLLBACK_FILES"
  bun tools/migration/reverse-download.ts
  idle_imports
  local current
  backend_state
  if [[ $phase == abort-* && $current != frozen ]]; then
    abort_state
    # Pause or push may never have succeeded. Don't retry the failed operation or
    # import into a writable destination. Prove no candidate edits need moving.
    step 'verify unchanged candidate before abandoning an incomplete freeze'
    bun tools/reverse-delta.ts "$state/T0.zip" "$state/T0.zip" "$attempt/OUT.zip"
    bun tools/delta.ts "$state/T0.zip" "$attempt/OUT.zip" "$state/T0.zip" "$attempt/plan"
    jq -se 'last.complete == true and all(.[]; .complete == true or .table == "memberStats")' "$attempt/plan"
    backend "$current"
    held=$observed_held closed=$observed_closed
    checkpoint "thaw-${phase#abort-}" T0
    restore "$current"
    return
  fi
  step 'verify frozen destination and absence of unfinished imports'
  [[ $current == frozen && ( $phase == fenced || $phase == abort-freezing ) ]]
  step 'capture fresh native rollback target'
  snapshot "$attempt/TARGET.zip"
  pg verify
  step 'merge PG writes with frozen Convex; reject conflicts'
  bun tools/reverse-delta.ts "$state/$base.zip" "$attempt/TARGET.zip" "$attempt/OUT.zip"
  unzip -tqq "$attempt/OUT.zip"
  manifest "$attempt/OUT.zip"
  backend frozen
  idle_imports
  pg verify
  step 'import checked full archive, retaining tables outside the import'
  printf '%s %s %s\n' "${attempt##*/}" "$(digest "$attempt/TARGET.zip")" "$(digest "$attempt/OUT.zip")" >"$state/pending"
  checkpoint importing "$base"
  switch_window
  convex import --replace --yes "$attempt/OUT.zip"
  step 're-export and compare every document and storage checksum before thaw'
  idle_imports
  backend frozen
  snapshot "$attempt/observed.zip"
  python3 -I tools/cutover/verify.py "$attempt/OUT.zip" "$attempt/observed.zip"
  pg verify
  backend frozen
  checkpoint restoring "$base"
  restore frozen
}

# Only the two sides of the interrupted transition are plausible. No reverse
# import here: preparation still permits continuations and holding permits writes.
abort_state() {
  case ${phase#*-}:${current%-paused} in
    holding:live|holding:holding|held:holding|preparing:holding|preparing:preparing) ;;
    prepared:preparing|certifying:preparing|certified:preparing|freezing:preparing) ;;
    *) return 1 ;;
  esac
}

restore() {
  step 'verify destination before restoring HTTP actions to Convex'
  local current
  backend_state
  [[ $# == 0 || $current == "$1" ]]
  if [[ $phase == thaw-* ]]; then
    if [[ ${current%-paused} != live ]]; then abort_state; fi
  else
    [[ $current == frozen || ${current%-paused} == live ]]
  fi
  switch_window
  route convex
  step 'restore reviewed writable backend with PG fenced'
  backend "$current"
  if [[ ${current%-paused} != live ]]; then
    local expected=live
    if [[ $current == frozen || $current == *-paused ]]; then expected=live-paused; fi
    switch_window
    push push live
    backend "$expected"
  fi
  step 'restore original frontend and verify restart'
  switch_window
  web convex
  step 'resume Convex crons and verify live backend'
  backend "$current"
  if [[ $current == live-paused ]]; then
    switch_window
    pause false
    backend live
  fi
  step 'smoke restored pages, session, bot, unsigned webhook and payment'
  bun tools/cutover/smoke.ts convex
  checkpoint restored "$base"
}

rollback() {
  fence
  if [[ $phase == restoring || $phase == thaw-* ]]; then restore; else reverse; fi
}
