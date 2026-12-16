#!/usr/bin/env bash
# Sent over stdin to the web host. Shares deploy/evergarden/deploy.sh's lock and relative links.
set -euo pipefail
umask 077
case $1 in
  staging) root=$HOME/gdgoc-web-staging; domain=gdgocipb.space; port=3104 ;;
  production) root=$HOME/gdgoc-web-prod; domain=gdgocipb.com; port=3320 ;;
  *) exit 1 ;;
esac
action=$2 revision=$3 old=$4 new=$5
state=${XDG_STATE_HOME:-$HOME/.local/state}/gdgoc-web
exec 9>"$state/deploy.lock"
flock -n 9
[[ $(systemctl --user show -p ActiveState --value gdgoc-web-deploy.timer) == inactive ]]
[[ $(systemctl --user show -p UnitFileState --value gdgoc-web-deploy.timer) == disabled ]]
cd "$root"
for build in "$old" "$new"; do
  [[ -s builds/$build/.next/BUILD_ID && $(<"builds/$build/.deploy-commit") == "$revision" ]]
done
[[ $(<"builds/$old/.backend") == convex && $(<"builds/$new/.backend") == elysia ]]
[[ -f builds/$old/.deploy-ok ]]
live=$(readlink current)
if [[ $action == inspect || $action == convex ]]; then
  # After the switch gdgoc-web deploys frontend-only Elysia releases (its ADR 0026), so the rollback
  # starts from OLD or any Elysia build, NEW included. Every other action requires the pair itself.
  [[ $live == "builds/$old" || ( $live =~ ^builds/[^/]+$ && -f $live/.backend && $(<"$live/.backend") == elysia ) ]]
else
  [[ $live == "builds/$old" || $live == "builds/$new" ]]
fi
case $action in
  check) [[ $live == "builds/$old" ]]; exit ;;
  inspect) exit 0 ;;
  elysia) [[ $live == "builds/$old" ]]; next=$new ;;
  convex) next=$old ;;
  *) exit 1 ;;
esac
# Rename within one filesystem. On an uncertain restart, recovery always restarts again.
tmp=$(mktemp -d .cutover.XXXXXXXX)
ln -s "builds/$next" "$tmp/link"
mv -T "$tmp/link" current
rmdir "$tmp"
systemctl --user restart gdgoc-web.service
for host in www league; do
  [[ $(curl -qsS --retry 15 --retry-connrefused --retry-delay 1 --max-time 5 -o /dev/null -w '%{http_code}' \
    -H "Host: $host.$domain" "http://127.0.0.1:$port/") == 200 ]]
done
systemctl --user is-active --quiet gdgoc-web.service
touch "builds/$next/.deploy-ok"
printf '%s cutover-%s %s %s\n' "$(date -u +%FT%TZ)" "$action" "$revision" "$next" >>"$state/deploys.log"
if [[ $action == convex ]]; then
  printf '%s\n' "$revision" >"$state/functions"
else
  # Never let a later normal deploy mistake the frozen bundle for the live release.
  printf 'frozen\n' >"$state/functions"
fi
