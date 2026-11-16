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

show_units() {
  scope="$1"; shift
  [ "$#" -gt 0 ] || return 0
  flag=""
  [ "$scope" = user ] && flag="--user"
  props="-p Id,LoadState,ActiveState,UnitFileState,ActiveEnterTimestamp,FragmentPath"
  out=$(systemctl $flag show --timestamp=unix $props -- "$@" 2>/dev/null) || out=$(systemctl $flag show $props -- "$@" 2>/dev/null)
  printf '%s\n\n' "$out" | awk -v scope="$scope" '
    function flush() { if (id != "" && load == "loaded") printf "unit %s|%s|%s|%s|%s|%s\n", scope, id, active, file, since, frag; id = ""; load = ""; active = ""; file = ""; since = ""; frag = "" }
    /^$/ { flush(); next }
    { k = $0; sub(/=.*/, "", k); v = $0; sub(/^[^=]*=/, "", v) }
    k == "Id" { id = v } k == "LoadState" { load = v } k == "ActiveState" { active = v }
    k == "UnitFileState" { file = v } k == "ActiveEnterTimestamp" { since = v } k == "FragmentPath" { frag = v }
    END { flush() }'
}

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

api=$(systemctl show -p LoadState -p FragmentPath honcho-api.service 2>/dev/null)
if [ -d /opt/honcho/app ] && printf '%s\n' "$api" | grep -qx 'LoadState=loaded' && ! printf '%s\n' "$api" | grep -q '^FragmentPath=.*generator'; then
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
else
  qdirs="$HOME/.config/containers/systemd"
  [ "$uid" = 0 ] && qdirs="$qdirs /etc/containers/systemd"
  dbname=""
  for d in $qdirs; do
    [ -d "$d" ] || continue
    scope=user
    [ "$d" = /etc/containers/systemd ] && scope=system
    for f in "$d"/honcho-*.container; do
      [ -f "$f" ] || continue
      layout=podman
      name=$(basename "$f" .container)
      img=$(sed -n 's/^Image=//p' "$f" | head -1)
      printf 'quadlet %s|%s|%s\n' "$scope" "$(safe "$name")" "$(safe "$img")"
      show_units "$scope" "$name.service"
      case "$name" in
        *-api)
          ef=$(sed -n 's/^EnvironmentFile=//p' "$f" | head -1 | sed "s|%h|$HOME|")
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
  done
  if [ "$layout" = none ] && command -v podman >/dev/null 2>&1; then
    found=$(timeout 15 podman ps -a --filter label=io.bb.honcho=1 --format '{{.Names}}|{{.State}}' 2>/dev/null)
    if [ -n "$found" ]; then
      layout=podman
      printf '%s\n' "$found" | while IFS= read -r c; do printf 'container %s\n' "$(safe "$c" | tr -d ' ')"; done
    fi
  fi
  if [ "$layout" = podman ]; then
    [ -n "$envfile" ] || { [ -f "$HOME/.config/honcho/honcho.env" ] && envfile="$HOME/.config/honcho/honcho.env"; }
    if [ "$uid" = 0 ]; then dirs="/var/lib/containers"; else dirs="$HOME/.local/share/containers"; fi
    if [ -n "$dbname" ] && command -v podman >/dev/null 2>&1; then
      q="SELECT json_build_object('pending',count(*) FILTER (WHERE NOT processed),'failed',count(*) FILTER (WHERE error IS NOT NULL)) FROM queue"
      out=$(timeout 15 podman exec "$dbname" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "$1"' sh "$q" 2>/dev/null | tail -1)
      [ -n "$out" ] && printf 'queue-db %s\n' "$(printf '%s' "$out" | tr -d '\n\r' | head -c 2000)"
    fi
  fi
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
