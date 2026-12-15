#!/usr/bin/env bash
# Command boundaries for cutover.test.ts only. No processes or data outside the fixture.
set -eu
cd "$HOME"
name=${0##*/}
event() {
  echo "$1" >>trace
  if [[ $1 == "${FAIL:-}" ]]; then
    echo private-row >&2
    echo private-row
    if [[ ${CODE:-} == signal ]]; then kill -TERM "$PPID"; exit 1; fi
    exit "${CODE:-1}"
  fi
}
case $name in
  systemctl)
    shift
    case $1 in
      show) if [[ $3 == ActiveState ]]; then echo inactive; else echo disabled; fi ;;
      disable|enable) [[ $2 == --now ]]; event "$*" ;;
      *) event "$1 ${!#}" ;;
    esac ;;
  ssh) shift 7; exec "$@" ;;
  curl) if [[ $* == *health ]]; then echo '{"ok":true}'; else event page; echo 200; fi ;;
  date)
    if [[ $1 == +%s ]]; then
      if [[ -n ${EXPIRE_AFTER:-} ]] && grep -Fxq "$EXPIRE_AFTER" trace; then echo $((NOW+600))
      elif [[ -n ${TICK:-} ]] && grep -Fxq status trace; then echo $((NOW+1))
      else echo "$NOW"; fi
      exit
    fi
    if [[ $1 != +%Y%m%d%H ]]; then exec /usr/bin/date "$@"; fi
    [[ $TZ == Asia/Jakarta ]]
    if [[ -n ${LATE:-} && $(<mode) == frozen ]]; then echo 2026121702; else echo "${WIB:-2026121701}"; fi ;;
  sync) event sync ;;
  bun)
    case $1 in
      -e) [[ $2 == *'_system/cli/queryImport:list'* && -z ${IMPORTS:-} ]] ;;
      tools/cutover/pg.ts) event "pg $2" ;;
      tools/migration/reverse-download.ts) [[ -d $ROLLBACK_FILES ]]; event mirror ;;
      tools/delta.ts) echo "${EDITS:-}" >"$5"; echo '{"complete":true}' >>"$5" ;;
      tools/cutover/push.ts)
        [[ $(sha256sum <"$3" | cut -d' ' -f1) == "$4" ]]
        if [[ $2 == push ]]; then
          event "push ${3##*/}"
          basename "$3" .json >mode
          event "installed $(<mode)"
        fi ;;
      tools/migration/reverse-manifest.ts)
        event "map ${2##*/}"
        [[ $3 == "$DEPLOY_TARGET" && $4 == "$REVISION" && $5 == "$CYCLE" ]]
        if [[ $2 == */T0.zip ]]; then
          [[ $# == 5 ]]
        else
          [[ $# == 10 && ${10} == "$PROOF" ]]
          [[ "$6 $7 $8 $9" == "$(jq -r '[.armedAt,.heldAt,.storageUntil,.closedAt] | join(" ")' receipt)" ]]
        fi
        echo native ;;
      tools/apply-delta.ts) [[ $2 == */T0.zip && $3 == */T1.zip && $4 == --apply ]]; event apply ;;
      tools/reverse-delta.ts)
        [[ ( $3 == */TARGET.zip || $3 == "$2" ) && $4 == */OUT.zip && ! -e $4 && $# == 4 ]]
        event "reverse ${2##*/}"; cp "$3" "$4"
        python3 -c 'import sys,zipfile; zipfile.ZipFile(sys.argv[1],"a").writestr("_storage/abc","fixture")' "$4" ;;
      tools/cutover/smoke.ts) event "smoke $2" ;;
      *) exit 10 ;;
    esac ;;
  convex)
    case "$1 $2" in
      'env set') event "pause $4"; echo "$4" >paused ;;
      'env get') event readback; cat paused ;;
      'run cutover:arm'|'run cutover:hold'|'run cutover:begin'|'run cutover:certify')
        event "$2"
        [[ $# == 3 ]]
        if [[ $2 != cutover:certify ]]; then [[ $(<mode) == holding && $3 == '{}' ]]; fi
        case $2 in
          cutover:arm) filter='.armedAt=$now | .storageUntil=$now' ;;
          cutover:hold) filter='.heldAt=$now | .storageUntil=($seal // .storageUntil)' ;;
          cutover:begin)
            if [[ -n ${LATE_WORK:-} ]]; then : >work; fi
            if [[ -e work ]]; then event "rejected busy"; exit 1; fi
            filter='.closedAt=$now' ;;
          cutover:certify)
            [[ $(<mode) == preparing ]]
            jq -e --arg c "$CYCLE" --arg e "$PROOF" '. == {cycle:$c,evidence:$e}' <<<"$3" >/dev/null
            filter='.evidence=$proof' ;;
        esac
        jq --argjson now "$((NOW*1000 + ${MS:-0}))" --argjson seal "${SEAL:-null}" --arg proof "$PROOF" "$filter" receipt >next
        mv next receipt
        event "committed $2" ;;
      'run cutover:status')
        event status
        [[ $# == 3 && $3 == '{}' ]]
        mode=$(<mode)
        case $mode in live) mode=writable ;; holding) mode=observing ;; esac
        reply=$(jq --arg mode "$mode" --argjson paused "$(<paused)" --arg revision "$REVISION" --arg cycle "$CYCLE" \
          --arg target "$DEPLOY_TARGET" --argjson auth "${AUTH:-true}" '
          ($mode=="frozen") as $f | . + {protocol:2,mode:$mode,revision:$revision,target:$target,cycle:$cycle,
          cronsPaused:$paused,cronGuard:true,authFrozen:($f and $auth),legacyFrozen:$f,storageFrozen:$f,
          jobsClear:true,workClear:true,paymentHeld:true,paymentsClear:true,
          drained:($f or ($mode=="preparing" and .evidence!=null))}' receipt)
        if [[ -e work ]]; then
          reply=$(jq '.workClear=false' <<<"$reply")
          event "$(jq -r '"busy \(.mode) closedAt=\(.closedAt)"' <<<"$reply")"
        fi
        if [[ -z ${AFTER:-} ]] || grep -Fxq "$AFTER" trace; then
          case ${GUARD:-} in
            rpc) echo "$reply"; exit 1 ;;
            empty) exit 0 ;;
            malformed) echo private-row; exit ;;
            multiple) echo "$reply" ;;
            duplicate) reply="{\"protocol\":2,${reply:1}" ;;
            legacy) reply=$(jq 'del(.protocol,.armedAt,.storageUntil,.jobsClear,.workClear)' <<<"$reply") ;;
            patch) reply=$(jq -c --argjson patch "$PATCH" '. + $patch' <<<"$reply") ;;
            missing) reply=$(jq -c --arg field "$FIELD" 'del(.[$field])' <<<"$reply") ;;
          esac
        fi
        echo "$reply" ;;
      'export --include-file-storage')
        event "export ${4##*/}"
        if [[ -e imported.zip ]]; then cp imported.zip "$4"; else
          cp native.zip "$4"
          python3 - "$4" <<'PY'
import json,os,sys,zipfile
with open("receipt") as f:
    row = json.load(f)
row.update(protocol=2,target=os.environ["DEPLOY_TARGET"],revision=os.environ["REVISION"],
           cycle=os.environ["CYCLE"],_id="control",_creationTime=row["armedAt"])
with zipfile.ZipFile(sys.argv[1],"a") as f:
    f.writestr("cutoverControl/documents.jsonl",json.dumps(row))
PY
        fi ;;
      'import --replace')
        [[ $3 == --yes && $4 == */OUT.zip ]]
        event import
        cp "$4" imported.zip
        if [[ -n ${DAMAGE:-} ]]; then
          python3 -c 'import zipfile; zipfile.ZipFile("imported.zip","a").writestr("_storage/other","private")'
        fi ;;
      *) exit 11 ;;
    esac ;;
  cf)
    [[ $1 == tunnels && $2 == config && $4 == "$CF_TUNNEL_ID" && -n $CLOUDFLARE_ACCOUNT_ID ]]
    event "cf $3"
    if [[ $3 == update ]]; then
      [[ $5 == --body && $6 == @/dev/stdin ]]
      jq -e '.config' "${6#@}" >ingress
    fi
    jq '{config:.}' ingress ;;
  *) exit 12 ;;
esac
