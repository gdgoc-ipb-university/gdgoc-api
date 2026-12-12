# shellcheck shell=bash
# The PUT replaces the entire configuration. Keep it on private stdin/files, never argv.
read_route() {
  cf tunnels config get "$CF_TUNNEL_ID" | jq -ceS '
    (if has("result") then select(.success == true) | .result else . end) | .config |
    select([.ingress[] | select(.hostname == "convex-site.gdgocipb.com")] | length == 1) |
    select(any(.ingress[]; .hostname == "convex-site.gdgocipb.com" and .path == null and
      (.service == "http://127.0.0.1:3211" or .service == "http://127.0.0.1:3340")))'
}

route() {
  if [[ $target == staging ]]; then
    step 'staging: verified manual webhook attestation; tunnel unchanged'
    return
  fi
  step 'validate production tunnel ingress'
  [[ $CLOUDFLARE_ACCOUNT_ID =~ ^[a-f0-9]{32}$ && $CF_TUNNEL_ID =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]]
  local before after actual port=3211
  before=$(read_route)
  case $1 in
    inspect) return ;;
    check) jq -e 'any(.ingress[]; .hostname == "convex-site.gdgocipb.com" and .service == "http://127.0.0.1:3211")' <<<"$before"; return ;;
    elysia) port=3340 ;;
    convex) ;;
    *) return 1 ;;
  esac
  after=$(jq -ceS --arg to "http://127.0.0.1:$port" '
    (.ingress[] | select(.hostname == "convex-site.gdgocipb.com").service) = $to' <<<"$before")
  if [[ $before != "$after" ]]; then
    step 'replace only convex-site service through cf and verify readback'
    jq -c '{config: .}' <<<"$after" | cf tunnels config update "$CF_TUNNEL_ID" --body @/dev/stdin
    actual=$(read_route)
    [[ $actual == "$after" ]]
  fi
}
