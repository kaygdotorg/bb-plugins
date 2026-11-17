// Fixed scripts for the ops changes (Q63, Q67): restart, health check, backup, the native updater,
// and the journal tail. Arguments arrive only as $1.. (validated by the runner); each script prints
// one JSON object on its last line. Written without "${" and backticks so they live in String.raw.

/** $1 scope (system|user), $2.. units. Restarts them in order, then prints each unit's state. */
export const RESTART_SCRIPT = String.raw`
set -u
export LC_ALL=C
scope="$1"; shift
flag=""
if [ "$scope" = user ]; then
  flag="--user"
  [ -n "$(printenv XDG_RUNTIME_DIR 2>/dev/null)" ] || export XDG_RUNTIME_DIR="/run/user/$(id -u)"
fi
rc=0
for unit in "$@"; do
  case "$unit" in honcho-*.service|postgresql*.service|valkey*.service|redis*.service) ;; *) echo "skipping $unit: not a Honcho unit"; continue ;; esac
  echo "restarting $unit"
  if ! systemctl $flag restart -- "$unit" 2>&1; then echo "$unit did not restart"; rc=1; fi
done
states=""
for unit in "$@"; do
  s=$(systemctl $flag is-active -- "$unit" 2>/dev/null | tr -cd 'a-z-')
  echo "$unit is $s"
  states="$states\"$unit\":\"$s\","
done
printf '{"ok":%s,"states":{%s}}\n' "$([ "$rc" = 0 ] && echo true || echo false)" "$(printf '%s' "$states" | sed 's/,$//')"
`;

/**
 * $1 scope, $2 API port (0: skip the API), $3 seconds to wait, $4.. units. Waits until every unit
 * is active and the API's /health answers 200, or the time runs out.
 */
export const HEALTH_SCRIPT = String.raw`
set -u
export LC_ALL=C
scope="$1"; port="$2"; wait="$3"; shift 3
flag=""
if [ "$scope" = user ]; then
  flag="--user"
  [ -n "$(printenv XDG_RUNTIME_DIR 2>/dev/null)" ] || export XDG_RUNTIME_DIR="/run/user/$(id -u)"
fi
end=$(( $(date +%s) + wait ))
while :; do
  down=""
  for unit in "$@"; do
    [ "$(systemctl $flag is-active -- "$unit" 2>/dev/null)" = active ] || down="$down $unit"
  done
  if [ "$port" = 0 ]; then code=200; else code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/health" 2>/dev/null); fi
  if [ -z "$down" ] && [ "$code" = 200 ]; then
    echo "all units active$([ "$port" = 0 ] || echo ', API health 200')"
    printf '{"ok":true,"down":[],"api":"%s"}\n' "$code"; exit 0
  fi
  if [ "$(date +%s)" -ge "$end" ]; then
    echo "still down:$down; API health $code"
    list=$(for u in $down; do printf '"%s",' "$u"; done | sed 's/,$//')
    printf '{"ok":false,"down":[%s],"api":"%s"}\n' "$list" "$(printf '%s' "$code" | tr -cd '0-9')"; exit 1
  fi
  sleep 3
done
`;

/**
 * Native backup. $1 env file, $2 backup dir, $3 how many dumps to keep.
 * DB_CONNECTION_URI is read from the env file here, on the server; it is never printed. The
 * password reaches pg_dump through PGPASSWORD (not argv, which other users could see).
 */
export const NATIVE_BACKUP_SCRIPT = String.raw`
set -u
export LC_ALL=C
envfile="$1"; dir="$2"; keep="$3"
[ -r "$envfile" ] || { echo "can't read the env file"; printf '{"ok":false,"error":"env-file"}\n'; exit 1; }
uri=$(awk '{ line = $0; sub(/^[ \t]*export[ \t]+/, "", line) } line ~ /^DB_CONNECTION_URI=/ { sub(/^DB_CONNECTION_URI=/, "", line); gsub(/^["'"'"']|["'"'"']$/, "", line); print line; exit }' "$envfile")
[ -n "$uri" ] || { echo "DB_CONNECTION_URI isn't set"; printf '{"ok":false,"error":"no-uri"}\n'; exit 1; }
rest=$(printf '%s' "$uri" | sed -E 's#^[a-z0-9+]+://##')
auth=""
case "$rest" in *@*) auth=$(printf '%s' "$rest" | sed 's/@[^@]*$//'); rest=$(printf '%s' "$rest" | sed 's/^.*@//') ;; esac
hostport=$(printf '%s' "$rest" | sed 's#/.*##')
db=$(printf '%s' "$rest" | sed -n 's#^[^/]*/\([^?]*\).*#\1#p')
dbuser=$(printf '%s' "$auth" | sed 's/:.*//')
pass=""
case "$auth" in *:*) pass=$(printf '%s' "$auth" | sed 's/^[^:]*://') ;; esac
pghost=$(printf '%s' "$hostport" | sed 's/:[0-9]*$//')
pgport=$(printf '%s' "$hostport" | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p')
[ -n "$pgport" ] || pgport=5432
[ -n "$pghost" ] || pghost=127.0.0.1
[ -n "$db" ] || db=honcho
decode() { printf '%b' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/%\([0-9A-Fa-f][0-9A-Fa-f]\)/\\x\1/g')"; }
export PGPASSWORD="$(decode "$pass")"
unset uri auth pass
mkdir -p -m 0700 "$dir" || { printf '{"ok":false,"error":"mkdir"}\n'; exit 1; }
ts=$(date -u +%Y%m%dT%H%M%SZ)
out="$dir/$ts.dump"
echo "dumping database $db on $pghost:$pgport"
if ! pg_dump -Fc -h "$pghost" -p "$pgport" -U "$(decode "$dbuser")" -d "$(decode "$db")" -f "$out.partial" 2>&1 | sed 's/^/pg_dump: /'; then :; fi
unset PGPASSWORD
readable=yes
if command -v pg_restore >/dev/null 2>&1; then pg_restore -l "$out.partial" >/dev/null 2>&1 || readable=no; fi
if [ ! -s "$out.partial" ] || [ "$readable" = no ]; then
  rm -f "$out.partial"; echo "the dump is empty or unreadable"; printf '{"ok":false,"error":"dump"}\n'; exit 1
fi
mv "$out.partial" "$out"; chmod 0600 "$out"
size=$(stat -c %s "$out")
removed=0
for old in $(ls -1t "$dir"/*.dump 2>/dev/null | tail -n +$(( keep + 1 ))); do rm -f "$old" && removed=$(( removed + 1 )); done
echo "saved $out ($size bytes); removed $removed older"
printf '{"ok":true,"path":"%s","size":%s,"removed":%s}\n' "$out" "$size" "$removed"
`;

/** The server's own updater (hd02: /usr/local/sbin/honcho-update --run). Its output is the step log. */
export const NATIVE_UPDATE_SCRIPT = String.raw`
set -u
export LC_ALL=C
[ -x /usr/local/sbin/honcho-update ] || { echo "the updater isn't installed"; printf '{"ok":false,"code":127}\n'; exit 1; }
/usr/local/sbin/honcho-update --run 2>&1
rc=$?
v=$(sed -n 's/^version *= *"\([^"]*\)".*/\1/p' /opt/honcho/app/pyproject.toml 2>/dev/null | head -1 | tr -cd 'A-Za-z0-9._+-')
printf '{"ok":%s,"code":%s,"version":"%s"}\n' "$([ "$rc" = 0 ] && echo true || echo false)" "$rc" "$v"
`;

/**
 * Read-only: what the native updater says about its last run (its own rollback happens inside
 * honcho-update --run). Prints the status fields of its state file and newest run record only.
 */
export const NATIVE_UPDATE_REPORT_SCRIPT = String.raw`
set -u
export LC_ALL=C
root=/var/lib/honcho/update
field() { [ -r "$2" ] && sed -n "s/.*\"$1\": *\"\([^\"]*\)\".*/\1/p" "$2" | head -1 | tr -cd 'A-Za-z0-9._:/+-'; }
state="$root/state.json"
last=$(ls -1t "$root"/runs/*.json 2>/dev/null | head -1)
s1=$(field status "$state"); r1=$(field rollback_release "$state")
s2=""; [ -n "$last" ] && s2=$(field status "$last")
echo "last update state: $s1; newest run record: $s2"
[ -n "$r1" ] && echo "previous release kept at $r1"
v=$(sed -n 's/^version *= *"\([^"]*\)".*/\1/p' /opt/honcho/app/pyproject.toml 2>/dev/null | head -1 | tr -cd 'A-Za-z0-9._+-')
printf '{"state":"%s","run":"%s","rollbackRelease":"%s","version":"%s"}\n' "$s1" "$s2" "$r1" "$v"
`;

/** $1 scope, $2 unit, $3 lines. The journal tail for one unit; the caller redacts it. */
export const LOGS_SCRIPT = String.raw`
set -u
export LC_ALL=C
scope="$1"; unit="$2"; n="$3"
flag=""
if [ "$scope" = user ]; then
  flag="--user"
  [ -n "$(printenv XDG_RUNTIME_DIR 2>/dev/null)" ] || export XDG_RUNTIME_DIR="/run/user/$(id -u)"
fi
journalctl $flag -u "$unit" -n "$n" --no-pager -o short-iso 2>&1 | tail -n "$n"
printf '{"ok":true}\n'
`;

/** $1 backup dir. Lists the native dumps (*.dump), newest first. Read-only. */
export const NATIVE_LIST_BACKUPS_SCRIPT = String.raw`
set -u
export LC_ALL=C
dir="$1"
out=""
if [ -d "$dir" ]; then
  for f in $(ls -1t "$dir" 2>/dev/null); do
    case "$f" in *.dump) ;; *) continue ;; esac
    case "$f" in *[!A-Za-z0-9._-]*) continue ;; esac
    s=$(stat -c '%s %Y' "$dir/$f" 2>/dev/null) || continue
    out="$out{\"name\":\"$f\",\"bytes\":$(printf '%s' "$s" | cut -d' ' -f1),\"at\":$(printf '%s' "$s" | cut -d' ' -f2)},"
  done
fi
printf '{"ok":true,"backups":[%s]}\n' "$(printf '%s' "$out" | sed 's/,$//')"
`;
