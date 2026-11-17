// The read-only probe (Q65). It works out the server's layout and reads its state: unit states,
// the env file's variable NAMES (never values), the app version, free disk, the API's /health and
// the failed-job count the server's own health check keeps. It writes nothing, starts nothing and
// installs nothing. It runs no podman command when the server is native-systemd.
//
// $1 (optional): the Honcho workspace, for the API's queue status when it answers without a key.
//
// Output: tagged lines, then one JSON object of scalars on the last line.
//   unit <scope>|<id>|<ActiveState>|<UnitFileState>|<ActiveEnterTimestamp>|<FragmentPath>
//   quadlet <scope>|<name>|<image>
//   container <name>|<state>
//   env <NAME>                     a variable that is set (non-empty) in the env file
//   health-file <json>             the server's own health check result, one line
//   queue-db <json>                {pending, failed} from the queue table (podman only)
//   queue-api <json>               the API's queue status, when it answered 200 without a key
//   account <name>|<0|1>|<0|1>     a default podman user (honcho, honcho-pod): exists, set up by bb
//   podman-owner <user>|<prefix>   whose podman server it is, and its name prefix
//   native-kept 1                  a move from systemd services kept the old ones (it can be undone)
//
// Written without "${" and backticks so it can live in String.raw.
export const PROBE_SCRIPT = String.raw`
set -u
export LC_ALL=C
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
workspace=""
[ "$#" -ge 1 ] && workspace="$1"
safe() { printf '%s' "$1" | tr -cd 'A-Za-z0-9._:@/+-' | head -c 300; }
host=$(safe "$(hostname 2>/dev/null || uname -n)")
user=$(safe "$(id -un 2>/dev/null)")
uid=$(id -u)
[ -n "$(printenv XDG_RUNTIME_DIR 2>/dev/null)" ] || export XDG_RUNTIME_DIR="/run/user/$uid"

# Names only: the value is read into awk to test that it is non-empty and is never printed.
env_names() {
  [ -r "$1" ] || return 0
  awk '{
    line = $0; sub(/^[ \t]*export[ \t]+/, "", line)
    if (match(line, /^[A-Z][A-Z0-9_]*=/)) {
      name = substr(line, 1, RLENGTH - 1); v = substr(line, RLENGTH + 1); gsub(/^[ \t]+|[ \t]+$/, "", v)
      if (v != "" && v != "\"\"" && v != "'"''"'") print "env " name
    }
  }' "$1" | sort -u
}

layout=none; version=""; envfile=""; dirs=""; port=8000; updater=""; updcfg=""

# Runs a read-only command as the podman owner: directly when that's this login, else (root) through runuser.
powner="$user"; phome="$HOME"
as_owner() {
  if [ "$powner" = "$user" ]; then "$@"
  else
    ouid=$(id -u "$powner" 2>/dev/null) || return 1
    runuser -u "$powner" -- env HOME="$phome" XDG_RUNTIME_DIR="/run/user/$ouid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$ouid/bus" "$@"
  fi
}

show_units() {
  scope="$1"; shift
  [ "$#" -gt 0 ] || return 0
  props="-p Id,LoadState,ActiveState,UnitFileState,ActiveEnterTimestamp,FragmentPath"
  if [ "$scope" = user ]; then
    out=$(as_owner systemctl --user show --timestamp=unix $props -- "$@" 2>/dev/null) || out=$(as_owner systemctl --user show $props -- "$@" 2>/dev/null)
  else
    out=$(systemctl show --timestamp=unix $props -- "$@" 2>/dev/null) || out=$(systemctl show $props -- "$@" 2>/dev/null)
  fi
  printf '%s\n\n' "$out" | awk -v scope="$scope" '
    function flush() { if (id != "" && load == "loaded") printf "unit %s|%s|%s|%s|%s|%s\n", scope, id, active, file, since, frag; id = ""; load = ""; active = ""; file = ""; since = ""; frag = "" }
    /^$/ { flush(); next }
    { k = $0; sub(/=.*/, "", k); v = $0; sub(/^[^=]*=/, "", v) }
    k == "Id" { id = v } k == "LoadState" { load = v } k == "ActiveState" { active = v }
    k == "UnitFileState" { file = v } k == "ActiveEnterTimestamp" { since = v } k == "FragmentPath" { frag = v }
    END { flush() }'
}

home_of() { getent passwd "$1" 2>/dev/null | cut -d: -f6; }
# A quadlet that is the plugin's: named honcho-* or carrying the plugin's label.
ours_quadlet() { case "$(basename "$1")" in honcho*) return 0;; esac; grep -q 'io.bb.honcho=1' "$1" 2>/dev/null; }
has_quadlets() { for f in "$1"/*.container; do [ -f "$f" ] && ours_quadlet "$f" && return 0; done; return 1; }

# The plugin's default podman users: does each exist, and did bb set it up (its comment or its quadlets)?
for a in honcho honcho-pod; do
  ex=0; mine=0
  if id -u "$a" >/dev/null 2>&1; then
    ex=1
    getent passwd "$a" | cut -d: -f5 | grep -q 'managed by bb' && mine=1
    ah=$(home_of "$a")
    [ -n "$ah" ] && has_quadlets "$ah/.config/containers/systemd" && mine=1
  fi
  printf 'account %s|%s|%s\n' "$a" "$ex" "$mine"
done

native_probe() {
  layout=native-systemd
  show_units system honcho-api.service honcho-deriver.service honcho-embeddings.service honcho-mcp.service \
    honcho-memory-health.service honcho-memory-health.timer honcho-update.service honcho-update.timer
  deps=$(systemctl show -p Requires --value honcho-api.service 2>/dev/null | tr ' ' '\n' | grep -E '^(postgresql|valkey|redis)[A-Za-z0-9@._-]*\.service$')
  [ -n "$deps" ] && show_units system $deps
  [ -f /etc/honcho/honcho.env ] && envfile=/etc/honcho/honcho.env
  version=$(sed -n 's/^version *= *"\([^"]*\)".*/\1/p' /opt/honcho/app/pyproject.toml 2>/dev/null | head -1)
  p=$(systemctl show -p ExecStart --value honcho-api.service 2>/dev/null | grep -o -- '--port [0-9]*' | head -1 | tr -cd '0-9')
  [ -n "$p" ] && port="$p"
  [ -x /usr/local/sbin/honcho-update ] && updater=/usr/local/sbin/honcho-update
  if [ -r /etc/honcho/update.json ]; then
    updcfg=$(python3 -c 'import json,sys; print(str(json.load(open(sys.argv[1])).get("enabled") is True).lower())' /etc/honcho/update.json 2>/dev/null)
  fi
  for d in /var/lib/pgsql /var/lib/honcho /opt/honcho; do [ -d "$d" ] && dirs="$dirs $d"; done
  if [ -r /var/lib/honcho/health/memory.json ]; then
    printf 'health-file %s\n' "$(tr -d '\n\r' < /var/lib/honcho/health/memory.json | head -c 20000)"
  fi
}

dbname=""; prefix=""
quadlets_in() {
  d="$1"; scope="$2"
  for f in "$d"/*.container; do
    [ -f "$f" ] || continue
    ours_quadlet "$f" || continue
    layout=podman
    name=$(basename "$f" .container)
    img=$(sed -n 's/^Image=//p' "$f" | head -1)
    printf 'quadlet %s|%s|%s\n' "$scope" "$(safe "$name")" "$(safe "$img")"
    show_units "$scope" "$name.service"
    case "$name" in
      *-api)
        prefix=$(printf '%s' "$name" | sed 's/api$//')
        ef=$(sed -n 's/^EnvironmentFile=//p' "$f" | head -1 | sed "s|%h|$phome|")
        [ -n "$ef" ] && envfile="$ef"
        pp=$(sed -n 's/^PublishPort=//p' "$f" | head -1 | awk -F: '{ if (NF >= 2) print $(NF-1) }' | tr -cd '0-9')
        [ -n "$pp" ] && port="$pp"
        version=$(printf '%s' "$img" | sed -n 's/.*:\(v\{0,1\}[0-9][A-Za-z0-9._-]*\)$/\1/p') ;;
      *-db|*-database|*-postgres)
        cn=$(sed -n 's/^ContainerName=//p' "$f" | head -1)
        [ -n "$cn" ] || cn="systemd-$name"
        dbname="$cn" ;;
    esac
  done
}

# Root also looks for the plugin's podman server under other users: the default names, users with
# lingering, and any user whose quadlet dir holds the plugin's files. Read-only: nothing is created.
candidates() {
  printf '%s\n' honcho honcho-pod
  ls -1 /var/lib/systemd/linger 2>/dev/null
  getent passwd 2>/dev/null | while IFS=: read -r n _ _ _ _ h _; do [ -n "$h" ] && [ -d "$h/.config/containers/systemd" ] && printf '%s\n' "$n"; done
}

podman_probe() {
  quadlets_in "$HOME/.config/containers/systemd" user
  if [ "$layout" = none ] && [ "$uid" = 0 ]; then
    quadlets_in /etc/containers/systemd system
  fi
  if [ "$layout" = none ] && [ "$uid" = 0 ]; then
    for c in $(candidates | tr -cd 'a-z0-9_.\n-' | awk '!seen[$0]++'); do
      [ "$c" = root ] && continue
      id -u "$c" >/dev/null 2>&1 || continue
      h=$(home_of "$c"); [ -n "$h" ] || continue
      has_quadlets "$h/.config/containers/systemd" || continue
      powner="$c"; phome="$h"
      quadlets_in "$h/.config/containers/systemd" user
      break
    done
  fi
  if [ "$layout" = none ] && command -v podman >/dev/null 2>&1; then
    found=$(timeout 15 podman ps -a --filter label=io.bb.honcho=1 --format '{{.Names}}|{{.State}}' 2>/dev/null)
    if [ -z "$found" ] && [ "$uid" = 0 ]; then
      for c in $(candidates | tr -cd 'a-z0-9_.\n-' | awk '!seen[$0]++'); do
        [ "$c" = root ] && continue
        cu=$(id -u "$c" 2>/dev/null) || continue
        h=$(home_of "$c"); [ -n "$h" ] || continue
        # Only users that already run podman: never make storage or a runtime dir for one.
        [ -d "$h/.local/share/containers/storage" ] && [ -d "/run/user/$cu" ] || continue
        powner="$c"; phome="$h"
        found=$(as_owner timeout 15 podman ps -a --filter label=io.bb.honcho=1 --format '{{.Names}}|{{.State}}' 2>/dev/null)
        [ -n "$found" ] && break
        powner="$user"; phome="$HOME"
      done
    fi
    if [ -n "$found" ]; then
      layout=podman
      printf '%s\n' "$found" | while IFS= read -r c; do printf 'container %s\n' "$(safe "$c" | tr -d ' ')"; done
    fi
  fi
  if [ "$layout" = podman ]; then
    printf 'podman-owner %s|%s\n' "$(safe "$powner")" "$(safe "$prefix")"
    [ -n "$prefix" ] && [ -f "$phome/.config/honcho/$prefix""native-units.state" ] && printf 'native-kept 1\n'
    [ -n "$envfile" ] || { [ -f "$phome/.config/honcho/honcho.env" ] && envfile="$phome/.config/honcho/honcho.env"; }
    if [ "$powner" = root ] || { [ "$uid" = 0 ] && [ "$powner" = "$user" ]; }; then dirs="/var/lib/containers"; else dirs="$phome/.local/share/containers"; fi
    if [ -n "$dbname" ] && command -v podman >/dev/null 2>&1; then
      q="SELECT json_build_object('pending',count(*) FILTER (WHERE NOT processed),'failed',count(*) FILTER (WHERE error IS NOT NULL)) FROM queue"
      out=$(as_owner timeout 15 podman exec "$dbname" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "$1"' sh "$q" 2>/dev/null | tail -1)
      [ -n "$out" ] && printf 'queue-db %s\n' "$(printf '%s' "$out" | tr -d '\n\r' | head -c 2000)"
    fi
  fi
}

# A native server whose API is running or turned on is the server. One that was turned off (a move
# to podman left it installed) yields to the podman server, if there is one.
native=0; native_on=0
api=$(systemctl show -p LoadState -p FragmentPath -p ActiveState -p UnitFileState honcho-api.service 2>/dev/null)
if [ -d /opt/honcho/app ] && printf '%s\n' "$api" | grep -qx 'LoadState=loaded' && ! printf '%s\n' "$api" | grep -q '^FragmentPath=.*generator'; then
  native=1
  printf '%s\n' "$api" | grep -Eqx 'ActiveState=(active|activating|reloading|failed)|UnitFileState=enabled' && native_on=1
fi
if [ "$native_on" = 1 ]; then
  native_probe
else
  podman_probe
  [ "$layout" = none ] && [ "$native" = 1 ] && native_probe
fi

[ -n "$envfile" ] && env_names "$envfile"

free=""; total=""; dpath=""
for d in $dirs; do
  line=$(df -P -B1 "$d" 2>/dev/null | awk 'NR == 2 { print $4 " " $2 }')
  [ -n "$line" ] || continue
  f=$(printf '%s' "$line" | cut -d' ' -f1); t=$(printf '%s' "$line" | cut -d' ' -f2)
  if [ -z "$free" ] || [ "$f" -lt "$free" ]; then free="$f"; total="$t"; dpath="$d"; fi
done

apihttp=""
if [ "$layout" != none ] && command -v curl >/dev/null 2>&1; then
  apihttp=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/health" 2>/dev/null)
  if [ -n "$workspace" ]; then
    body=$(curl -s -m 5 -w '\n%{http_code}' "http://127.0.0.1:$port/v3/workspaces/$workspace/queue/status" 2>/dev/null)
    if [ "$(printf '%s\n' "$body" | tail -1)" = 200 ]; then
      printf 'queue-api %s\n' "$(printf '%s\n' "$body" | sed '$d' | tr -d '\n\r' | head -c 20000)"
    fi
  fi
fi

printf '{"hostname":"%s","user":"%s","layout":"%s","version":"%s","envFile":"%s","updater":"%s","updaterConfig":"%s","diskPath":"%s","diskFree":"%s","diskTotal":"%s","apiHttp":"%s","port":"%s"}\n' \
  "$host" "$user" "$layout" "$(safe "$version")" "$(safe "$envfile")" "$updater" "$(safe "$updcfg")" "$(safe "$dpath")" "$(safe "$free")" "$(safe "$total")" "$(safe "$apihttp")" "$(safe "$port")"
`;
