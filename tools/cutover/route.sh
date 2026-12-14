# shellcheck shell=bash
readonly convex_service=http://localhost:3311 elysia_service=http://127.0.0.1:3340
# The PUT replaces the entire configuration. Keep it on private stdin/files, never argv.
read_route() {
  cf tunnels config get "$CF_TUNNEL_ID" | jq -ceS --arg convex "$convex_service" --arg elysia "$elysia_service" '
    (if has("result") then select(.success == true) | .result else . end) | .config |
    select([.ingress[] | select(.hostname == "convex-site.gdgocipb.com")] | length == 1) |
    select(any(.ingress[]; .hostname == "convex-site.gdgocipb.com" and .path == null and
      (.service == $convex or .service == $elysia)))'
}

route() {
  if [[ $target == staging ]]; then
    step 'staging: verified manual webhook attestation; tunnel unchanged'
    return
  fi
  step 'validate production tunnel ingress'
  [[ $CLOUDFLARE_ACCOUNT_ID =~ ^[a-f0-9]{32}$ && $CF_TUNNEL_ID =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]]
  local before after actual destination
  before=$(read_route)
  case $1 in
    inspect) return ;;
    check) jq -e --arg convex "$convex_service" 'any(.ingress[]; .hostname == "convex-site.gdgocipb.com" and .service == $convex)' <<<"$before"; return ;;
    elysia) destination=$elysia_service ;;
    convex) destination=$convex_service ;;
    *) return 1 ;;
  esac
  after=$(jq -ceS --arg to "$destination" '
    (.ingress[] | select(.hostname == "convex-site.gdgocipb.com").service) = $to' <<<"$before")
  if [[ $before != "$after" ]]; then
    step 'replace only convex-site service through cf and verify readback'
    switch_window
    jq -c '{config: .}' <<<"$after" | cf tunnels config update "$CF_TUNNEL_ID" --body @/dev/stdin
    actual=$(read_route)
    [[ $actual == "$after" ]]
  fi
}
