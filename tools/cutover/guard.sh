# shellcheck shell=bash
# No configuration is sourced. Approvals are single-use and tied to this host's plan.
private() { [[ ! -L $1 && $(stat -c '%u:%a' "$1") == "$UID:$2" ]]; }
digest() { sha256sum <"$1" | cut -d' ' -f1; }

plan() {
  private "$state" 700
  private "$state/plan" 600
  read -r target release old new api t0 live holding preparing frozen cycle extra <"$state/plan"
  [[ $(wc -l <"$state/plan") == 1 && $(<"$state/plan") == "$target $release $old $new $api $t0 $live $holding $preparing $frozen $cycle" ]]
  [[ ! $extra && $target == "$DEPLOY_TARGET" && $(<"$HOME/.config/gdgoc-api/target.env") == "DEPLOY_TARGET=$target" ]]
  [[ $release =~ ^[a-f0-9]{40}$ && $api =~ ^[a-f0-9]{40}$ && $(<.deploy-ok) == "$api" ]]
  [[ $old =~ ^[a-zA-Z0-9_-]+$ && $new =~ ^[a-zA-Z0-9_-]+$ && $old != "$new" ]]
  for hash in "$t0" "$live" "$holding" "$preparing" "$frozen" "$cycle"; do [[ $hash =~ ^[a-f0-9]{64}$ ]]; done
  [[ $(printf '%s\n' "$live" "$holding" "$preparing" "$frozen" | sort -u | wc -l) == 4 ]]
  [[ ! -e $root/switching && ! -e .env && ! -e .env.local && -n $BOT_READ_KEY && -n $CUTOVER_COOKIE ]]
  [[ -n $DATABASE_URL && -n $MIGRATION_DATABASE_URL && -n $CONVEX_TABLE_NUMBERS && -z ${CONVEX_DEPLOYMENT:-} ]]
  case $target in
    staging)
      domain=gdgocipb.space host=durin@tsukuru authority=rehearsal
      [[ $CONVEX_DEPLOY_KEY == 'dev:proficient-bandicoot-256|'?* && -z ${CONVEX_SELF_HOSTED_ADMIN_KEY:-}${CONVEX_SELF_HOSTED_URL:-} ]]
      export CUTOVER_CONVEX=https://proficient-bandicoot-256.convex.cloud
      export CUTOVER_SITE=https://proficient-bandicoot-256.convex.site
      if [[ $action == switch ]]; then CUTOVER_SITE=$API_URL; fi ;;
    production)
      domain=gdgocipb.com host=arisu@mitya authority=Aldio
      [[ -z ${CONVEX_DEPLOY_KEY:-} && $CONVEX_SELF_HOSTED_URL == https://convex.gdgocipb.com && -n $CONVEX_SELF_HOSTED_ADMIN_KEY ]]
      export CUTOVER_CONVEX=$CONVEX_SELF_HOSTED_URL CUTOVER_SITE=https://convex-site.gdgocipb.com ;;
    *) return 1 ;;
  esac
  [[ $API_URL == "https://api.$domain" && $SITE_URL == "https://www.$domain" && $LEAGUE_URL == "https://league.$domain" ]]
  [[ ${PORT:-3340} == 3340 ]]
  local runtime=$HOME/credentials/gdgoc-api/runtime.env name value
  private "$runtime" 600
  for name in DATABASE_URL CONVEX_TABLE_NUMBERS API_URL SITE_URL LEAGUE_URL; do
    value=$(grep -E "^[[:space:]]*$name[[:space:]]*=" "$runtime")
    [[ $value == "$name=${!name}" ]]
  done
  binding=$(digest "$state/plan")
}

switch_window() {
  local now day
  now=$(date +%s)
  ((now < expires && expires <= now + 900))
  if [[ $target == production && $action == switch ]]; then
    day=$(TZ=Asia/Jakarta date +%Y%m%d%H)
    [[ $day == 2026121522 || $day == 202612160[1-4] || $day == 2026121701 || $day == 2027010701 ]]
  fi
}

journal_line() {
  printf '%s %s %s %s %s %s %s %s\n' "$binding" "$phase" "$base" "$armed" "$held" "$storage" "$closed" "$proof"
}

journal() {
  local stamp
  phase=new base=T0 armed=null held=null storage=null closed=null proof=-
  if [[ $action == arm ]]; then
    [[ ! -e $state/journal && ! -L $state/journal ]]
  else
    private "$state/journal" 600
    read -r _ phase base armed held storage closed proof <"$state/journal"
    cmp -s "$state/journal" <(journal_line)
    for stamp in "$armed" "$held" "$storage" "$closed"; do [[ $stamp =~ ^(null|[1-9][0-9]{12})$ ]]; done
    [[ $proof =~ ^(-|[a-f0-9]{64})$ ]]
    case $action:$phase in
      hold:armed|prepare:held|certify:prepared|switch:certified) ;;
      rollback:*)
        [[ $phase =~ ^((abort-|thaw-)?(arming|armed|holding|held|closing|preparing|prepared|certifying|certified|freezing)|writers|applying|fenced|importing|restoring)$ ]] ;;
      *) return 1 ;;
    esac
    case $phase in
      writers|importing|restoring) [[ $base == T0 || $base == T1 ]] ;;
      applying) [[ $base == unknown ]] ;;
      fenced) [[ $base =~ ^(T0|T1|unknown)$ ]] ;;
      *) [[ $base == T0 ]] ;;
    esac
    # The storage horizon moves until hold seals it. Only thaw may already
    # contain the result of a mutation whose acknowledgement was lost.
    if [[ $held == null ]]; then
      [[ $storage == null && $closed == null ]]
    else
      [[ $armed != null && $storage != null ]]
    fi
    case ${phase#*-} in
      arming) [[ ( $phase == thaw-arming || $armed == null ) && $held == null && $proof == - ]] ;;
      armed|holding) [[ $armed != null && ( $phase == thaw-holding || $held == null ) && $closed == null && $proof == - ]] ;;
      held|closing) [[ $held != null && ( $phase == thaw-closing || $closed == null ) && $proof == - ]] ;;
      preparing|prepared) [[ $closed != null && $proof == - ]] ;;
      *) [[ $closed != null && $proof != - ]] ;;
    esac
  fi
  if [[ $action != rollback ]]; then [[ ! -e $state/T1.zip && ! -e $state/reconciled ]]; fi
  if [[ $action == certify || $action == switch ]]; then
    private "$state/evidence" 600
    [[ -s $state/evidence ]]
    approved_proof=$(digest "$state/evidence")
    if [[ $action == switch ]]; then [[ $proof == "$approved_proof" ]]; fi
  else
    approved_proof=$proof
  fi
}

authorize() {
  local gate=$state/approve line route=cf
  private "$gate" 600
  read -r expires line <"$gate"
  [[ $expires =~ ^[1-9][0-9]{9}$ ]]
  switch_window
  if [[ $target == staging ]]; then
    route=webhook:$CUTOVER_SITE/league/payments/ngonlenin
  fi
  cmp -s "$gate" <(printf '%s\n' "$expires $authority $target $action $binding $route $approved_proof")
  attempt=$(mktemp -d "$state/attempt.XXXXXXXX")
  mv -T "$gate" "$attempt/approval"
}
