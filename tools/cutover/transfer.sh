# shellcheck shell=bash
freeze() {
  step 'pause Convex crons and verify readback'
  pause true
  step 'install reviewed frozen bundle; verify auth, legacy, storage and drain barriers'
  push push frozen
  backend frozen true
}

forward() {
  checkpoint freezing T0
  freeze
  stop_worker
  checkpoint writers T0
  step 'switch HTTP actions with API available for webhooks'
  route elysia
  health "$CUTOVER_SITE"
  step 'activate prebuilt Elysia frontend and check both hosts'
  web elysia
  step 'export frozen T1 with files and verify native ID inventory'
  backend frozen true
  snapshot "$state/T1.zip"
  digest "$state/T1.zip" >"$state/T1.sha256"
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
  unit enable --now gdgoc-api-worker.service
  writer gdgoc-api-worker.service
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
    backend frozen true
    idle_imports
    snapshot "$attempt/recovery.zip"
    if python3 -I tools/cutover/verify.py "$state/$prior/OUT.zip" "$attempt/recovery.zip"; then
      pg verify
      checkpoint restoring "$base"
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
  if [[ $phase == aborting ]] && ! backend frozen true; then
    # Pause or push may never have succeeded. Don't retry the failed operation or
    # import into a writable destination. Prove no candidate edits need moving.
    step 'verify unchanged candidate before abandoning an incomplete freeze'
    bun tools/reverse-delta.ts "$state/T0.zip" "$state/T0.zip" "$attempt/OUT.zip"
    bun tools/delta.ts "$state/T0.zip" "$attempt/OUT.zip" "$state/T0.zip" "$attempt/plan"
    jq -se 'last.complete == true and all(.[]; .complete == true or .table == "memberStats")' "$attempt/plan"
    checkpoint restoring T0
    return
  fi
  step 'verify frozen destination and absence of unfinished imports'
  backend frozen true
  step 'capture fresh native rollback target'
  snapshot "$attempt/TARGET.zip"
  pg verify
  step 'merge PG writes with frozen Convex; reject conflicts'
  bun tools/reverse-delta.ts "$state/$base.zip" "$attempt/TARGET.zip" "$attempt/OUT.zip"
  unzip -tqq "$attempt/OUT.zip"
  manifest "$attempt/OUT.zip"
  backend frozen true
  idle_imports
  pg verify
  step 'import checked full archive, retaining tables outside the import'
  printf '%s %s %s\n' "${attempt##*/}" "$(digest "$attempt/TARGET.zip")" "$(digest "$attempt/OUT.zip")" >"$state/pending"
  checkpoint importing "$base"
  convex import --replace --yes "$attempt/OUT.zip"
  step 're-export and compare every document and storage checksum before thaw'
  idle_imports
  backend frozen true
  snapshot "$attempt/observed.zip"
  python3 -I tools/cutover/verify.py "$attempt/OUT.zip" "$attempt/observed.zip"
  pg verify
  checkpoint restoring "$base"
}

rollback() {
  fence
  if [[ $phase != restoring ]]; then reverse; fi
  step 'restore HTTP actions to Convex'
  route convex
  step 'restore reviewed writable backend with PG fenced'
  if ! backend live true && ! backend live false; then push push live; fi
  step 'restore original frontend and verify restart'
  web convex
  step 'resume Convex crons and verify live backend'
  if ! backend live false; then
    pause false
    backend live false
  fi
  step 'smoke restored pages, session, bot, unsigned webhook and payment'
  bun tools/cutover/smoke.ts convex
  checkpoint restored "$base"
}
