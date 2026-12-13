# shellcheck shell=bash
prepare() {
  case $action in
    arm)
      step 'install reviewed observation bundle and start tracking grants'
      backend writable fresh
      checkpoint arming T0
      switch_window
      push push holding
      backend observing fresh
      switch_window
      convex run cutover:arm '{}'
      backend observing armed
      armed=$observed_armed
      checkpoint armed T0 ;;
    hold)
      step 'verify warm-up and payment hold; seal upload grants'
      backend observing armed
      checkpoint holding T0
      switch_window
      convex run cutover:hold '{}'
      backend observing held
      held=$observed_held storage=$observed_storage
      checkpoint held T0 ;;
    prepare)
      step 'verify grant expiry, payments and accepted work; close ingress'
      backend observing held
      checkpoint closing T0
      switch_window
      convex run cutover:begin '{}'
      backend observing closed
      closed=$observed_closed
      checkpoint preparing T0
      switch_window
      push push preparing
      backend preparing closed
      checkpoint prepared T0 ;;
    certify)
      step 'bind reviewed external evidence and verify drain'
      backend preparing closed
      proof=$approved_proof
      checkpoint certifying T0
      switch_window
      convex run cutover:certify "{\"cycle\":\"$cycle\",\"evidence\":\"$proof\"}"
      backend preparing certified
      [[ $drained == true ]]
      checkpoint certified T0 ;;
  esac
}

forward() {
  step 'verify certified preparation before pausing Convex crons'
  backend preparing certified
  checkpoint freezing T0
  switch_window
  pause true
  backend preparing-paused certified
  step 'install reviewed frozen bundle; verify auth, legacy, storage and drain barriers'
  switch_window
  push push frozen
  backend frozen certified
  stop_worker
  backend frozen certified
  switch_window
  checkpoint writers T0
  step 'switch HTTP actions with API available for webhooks'
  switch_window
  route elysia
  health "$CUTOVER_SITE"
  step 'activate prebuilt Elysia frontend and check both hosts'
  backend frozen certified
  switch_window
  web elysia
  step 'export frozen T1 with files and verify native ID inventory'
  backend frozen certified
  snapshot "$state/T1.zip"
  digest "$state/T1.zip" >"$state/T1.sha256"
  backend frozen certified
  step 'reconcile T0 to T1 against concurrent API writes'
  switch_window
  checkpoint applying unknown
  switch_window
  if bun tools/apply-delta.ts "$state/T0.zip" "$state/T1.zip" --apply; then
    checkpoint writers T1
  else
    # Only a reported conflict proves the apply transaction didn't commit.
    rc=$?
    if ((rc == 2)); then checkpoint writers T0; fi
    return "$rc"
  fi
  step 'start worker and resume schedules'
  backend frozen certified
  switch_window
  unit enable --now gdgoc-api-worker.service
  writer gdgoc-api-worker.service
  backend frozen certified
  switch_window
  pg resume
  step 'smoke pages, session, bot, unsigned webhook, payment and live subscription'
  switch_window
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
  if [[ $base == T1 ]]; then
    [[ $(digest "$state/T1.zip") == "$(<"$state/T1.sha256")" ]]
    frozen_manifest "$state/T1.zip"
  fi
  if [[ $phase == importing ]]; then
    step 'resolve interrupted import against saved input and output'
    local prior before expected
    read -r prior before expected <"$state/pending"
    [[ $prior =~ ^attempt\.[a-zA-Z0-9]{8}$ ]]
    [[ $(digest "$state/$prior/TARGET.zip") == "$before" && $(digest "$state/$prior/OUT.zip") == "$expected" ]]
    backend frozen certified
    idle_imports
    snapshot "$attempt/recovery.zip"
    if python3 -I tools/cutover/verify.py "$state/$prior/OUT.zip" "$attempt/recovery.zip"; then
      pg verify
      backend frozen certified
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
    # Pin what actually committed, including an interrupted hold. A lost
    # certify keeps its approval digest, but is not proof of certification.
    armed=$observed_armed held=$observed_held closed=$observed_closed
    if [[ $held != null ]]; then storage=$observed_storage; fi
    phase=thaw-${phase#abort-}
    if [[ $phase == thaw-certifying && $stamped == certified ]]; then phase=thaw-certified; fi
    backend "$current" "$stamped"
    checkpoint "$phase" T0
    restore "$current"
    return
  fi
  step 'verify frozen destination and absence of unfinished imports'
  [[ $current == frozen && $stamped == certified && ( $phase == fenced || $phase == abort-freezing ) ]]
  step 'capture fresh native rollback target'
  snapshot "$attempt/TARGET.zip"
  pg verify
  step 'merge PG writes with frozen Convex; reject conflicts'
  bun tools/reverse-delta.ts "$state/$base.zip" "$attempt/TARGET.zip" "$attempt/OUT.zip"
  unzip -tqq "$attempt/OUT.zip"
  frozen_manifest "$attempt/OUT.zip"
  backend frozen certified
  idle_imports
  pg verify
  step 'import checked full archive, retaining tables outside the import'
  printf '%s %s %s\n' "${attempt##*/}" "$(digest "$attempt/TARGET.zip")" "$(digest "$attempt/OUT.zip")" >"$state/pending"
  checkpoint importing "$base"
  switch_window
  convex import --replace --yes "$attempt/OUT.zip"
  step 're-export and compare every document and storage checksum before thaw'
  idle_imports
  backend frozen certified
  snapshot "$attempt/observed.zip"
  python3 -I tools/cutover/verify.py "$attempt/OUT.zip" "$attempt/observed.zip"
  pg verify
  backend frozen certified
  checkpoint restoring "$base"
  restore frozen
}

# Only the two sides of the interrupted transition are plausible. No reverse
# import here: preparation still permits continuations and holding permits writes.
abort_state() {
  case ${phase#*-}:$current:$stamped in
    arming:writable:fresh|arming:observing:fresh|arming:observing:armed|armed:observing:armed) ;;
    holding:observing:armed|holding:observing:held|held:observing:held) ;;
    closing:observing:held|closing:observing:closed) ;;
    preparing:observing:closed|preparing:preparing:closed|prepared:preparing:closed) ;;
    certifying:preparing:closed|certifying:preparing:certified|certified:preparing:certified) ;;
    freezing:preparing:certified|freezing:preparing-paused:certified) ;;
    *) return 1 ;;
  esac
}

restore() {
  step 'verify destination before restoring HTTP actions to Convex'
  local current
  backend_state
  [[ $# == 0 || $current == "$1" ]]
  if [[ $phase == thaw-* ]]; then
    if [[ $current == writable-paused ]]; then
      [[ $phase == thaw-freezing ]]
    elif [[ $current != writable ]]; then
      abort_state
    fi
  else
    [[ $stamped == certified && ( $current == frozen || ${current%-paused} == writable ) ]]
  fi
  switch_window
  route convex
  step 'restore reviewed writable backend with PG fenced'
  backend "$current" "$stamped"
  if [[ ${current%-paused} != writable ]]; then
    local expected=writable
    if [[ $current == frozen || $current == *-paused ]]; then expected=writable-paused; fi
    switch_window
    push push live
    backend "$expected" "$stamped"
  fi
  step 'restore original frontend and verify restart'
  switch_window
  web convex
  step 'resume Convex crons and verify live backend'
  backend "$current" "$stamped"
  if [[ $current == writable-paused ]]; then
    switch_window
    pause false
    backend writable certified
  fi
  step 'smoke restored pages, session, bot, unsigned webhook and payment'
  switch_window
  bun tools/cutover/smoke.ts convex
  checkpoint restored "$base"
}

rollback() {
  fence
  if [[ $phase == restoring || $phase == thaw-* ]]; then restore; else reverse; fi
}
