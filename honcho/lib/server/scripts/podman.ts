// Fixed scripts for the plugin's podman layout (Q66, Q67). Each runs over stdin
// to `bash -s` (lib/server/ssh.ts), takes its arguments only as $1.., and prints
// one JSON object on its last line: {"ok":true,...} or {"ok":false,"error":"..."}.
//
// Every script starts with $1 = the podman user and $2 = the name prefix. It may
// run as that user (bb's machine, or ssh as the user) or as root (ssh root@host),
// in which case user-level commands go through runuser. When the caller has
// no_new_privs set (bb's own processes on hd01 do), rootless podman can't map
// its user namespace, so podman commands go through the user's systemd manager
// (systemd-run --user --pipe), which doesn't inherit it.
//
// Secrets (database password, AUTH_JWT_SECRET, the old server's env values) are
// generated or read on the server and written straight into 0600 files there.
// No script prints a secret, except KEY_SCRIPT, which prints the admin key it
// mints on its last line for the handler to hand to the caller only.
//
// Written in String.raw with "#{" standing for bash's "${", so nothing is
// interpolated on the TypeScript side.

const sh = (text: string) => text.replaceAll("#{", "${");

/** Shared helpers. The body runs inside __main with stdin from /dev/null; the payload (if any) is in $PAYLOAD. */
const PRELUDE = String.raw`
set -Eeuo pipefail
export LC_ALL=C
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
jstr() { local s="$1"; s=#{s//\\/\\\\}; s=#{s//\"/\\\"}; s=$(printf '%s' "$s" | tr -d '\000-\037'); printf '"%s"' "$s"; }
fail() { trap - ERR; printf '{"ok":false,"error":%s}\n' "$(jstr "$1")"; exit 1; }
trap 'fail "A command failed on the server (line $LINENO)."' ERR
[ "$#" -ge 2 ] || fail "The script needs the user and the name prefix."
U="$1"; P="$2"; shift 2
case "$U" in ''|*[!a-z0-9_-]*) fail "The user name isn't valid.";; esac
case "$P" in ''|*[!a-z0-9-]*|*[!-]) fail "The name prefix isn't valid.";; esac
ME=$(id -un); MYUID=$(id -u)
NNP=$(awk '/^NoNewPrivs:/ { print $2 }' /proc/self/status 2>/dev/null || true)
ROLES="db cache embeddings api deriver"
QUADLETS="net.network db.volume cache.volume models.volume db.container cache.container embeddings.container api.container deriver.container"
ctx() {
  id -u "$U" >/dev/null 2>&1 || fail "The user $U doesn't exist on the server."
  if [ "$ME" != "$U" ] && [ "$MYUID" != 0 ]; then fail "Running the server as $U needs root on the server. Connect as root, or use the user $ME."; fi
  UUID=$(id -u "$U"); UHOME=$(getent passwd "$U" | cut -d: -f6)
  RT="/run/user/$UUID"
  QD="$UHOME/.config/containers/systemd"; SD="$UHOME/.config/honcho"; BD="$UHOME/.local/share/honcho/backups"
}
us() {
  if [ "$ME" = "$U" ]; then env XDG_RUNTIME_DIR="$RT" DBUS_SESSION_BUS_ADDRESS="unix:path=$RT/bus" "$@"
  else runuser -u "$U" -- env HOME="$UHOME" XDG_RUNTIME_DIR="$RT" DBUS_SESSION_BUS_ADDRESS="unix:path=$RT/bus" "$@"; fi
}
usc() { us systemctl --user "$@"; }
pm() { if [ "$NNP" = 1 ]; then us systemd-run --user --wait --pipe --quiet --collect podman "$@"; else us podman "$@"; fi; }
wfile() { us sh -c 'umask 077; cat > "$1.tmp" && mv -f "$1.tmp" "$1"' sh "$1"; }
rnd() { if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1"; else head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; fi; }
# Where the API listens, from its own quadlet: "<host> <port>".
apiaddr() {
  local pp; pp=$(sed -n 's/^PublishPort=//p' "$QD/#{P}api.container" 2>/dev/null | head -1)
  [ -n "$pp" ] || fail "The Honcho API service file isn't there."
  local h=#{pp%%:*} rest=#{pp#*:}; local p=#{rest%%:*}
  [ "$h" = 0.0.0.0 ] && h=127.0.0.1
  printf '%s %s' "$h" "$p"
}
# A user bb set up (its comment), or one already running bb's quadlets.
ours() {
  getent passwd "$1" | cut -d: -f5 | grep -q 'managed by bb' && return 0
  local h; h=$(getent passwd "$1" | cut -d: -f6)
  [ -n "$h" ] && grep -qs 'io.bb.honcho=1' "$h"/.config/containers/systemd/*.container
}
# bb never runs its server in an account something else uses (hd02 runs its native server as honcho).
notclash() { [ "$U" = "$ME" ] || ours "$U" || fail "The user $U already exists on the server and bb didn't set it up, so bb won't run its server there. Pick another name, like honcho-pod."; }
installed() { [ -f "$QD/#{P}api.container" ] || fail "There's no Honcho podman server named $P for $U."; }
backupname() { case "$1" in "$P"backup-*.dump|"$P"pre-upgrade-*.dump|"$P"pre-restore-*.dump|"$P"migrate-*.dump) ;; *) return 1;; esac; case "$1" in */*|*[!A-Za-z0-9._-]*) return 1;; esac; }
`;

function script(body: string): string {
  // The payload line must be one line: bash reads the script from the same
  // stdin, so $(cat) takes whatever follows it.
  return sh(`${PRELUDE}\n__main() {\n${body}\n}\nPAYLOAD=$(cat); __main "$@" </dev/null; exit $?\n`);
}

/** $3 bind address, $4 API port. Read-only. */
export const CHECK_SCRIPT = script(String.raw`
  BIND="$1"; PORT="$2"
  command -v podman >/dev/null 2>&1 || fail "Podman isn't installed on the server."
  ver=$(podman --version 2>/dev/null | awk '{ print $NF }')
  major=#{ver%%.*}
  case "$major" in ''|*[!0-9]*) fail "Couldn't read the podman version.";; esac
  [ "$major" -ge 5 ] || fail "Podman $ver is too old. Version 5 or newer is needed."
  [ -d /run/systemd/system ] || fail "The server doesn't run systemd."
  q=""; for g in /usr/lib/systemd/user-generators/podman-user-generator /usr/libexec/podman/quadlet /usr/lib/podman/quadlet; do [ -e "$g" ] && q=1; done
  [ -n "$q" ] || fail "Podman's quadlet support isn't installed on the server."
  command -v loginctl >/dev/null 2>&1 || fail "loginctl isn't available on the server."
  command -v curl >/dev/null 2>&1 || fail "curl isn't installed on the server."
  if command -v ss >/dev/null 2>&1 && ss -Htln 2>/dev/null | awk '{ print $4 }' | grep -Eq ":$PORT\$"; then fail "Port $PORT is already in use on the server."; fi
  exists=false; linger=false; subids=false; root=false
  [ "$MYUID" = 0 ] && root=true
  if id -u "$U" >/dev/null 2>&1; then
    exists=true
    notclash
    [ "$(loginctl show-user "$U" -p Linger --value 2>/dev/null || true)" = yes ] && linger=true
    ctx
    [ -e "$QD/#{P}api.container" ] && fail "A Honcho server named $P already exists for $U."
  else
    [ "$MYUID" = 0 ] || fail "The user $U doesn't exist, and creating it needs root on the server."
  fi
  grep -q "^$U:" /etc/subuid 2>/dev/null && subids=true
  echo "Podman $ver, systemd and quadlets are ready."
  printf '{"ok":true,"podman":%s,"userExists":%s,"linger":%s,"subids":%s,"root":%s}\n' "$(jstr "$ver")" "$exists" "$linger" "$subids" "$root"
`);

/** Creates the user (root only) and turns on linger. */
export const USER_SCRIPT = script(String.raw`
  if ! id -u "$U" >/dev/null 2>&1; then
    [ "$MYUID" = 0 ] || fail "Creating the user $U needs root on the server."
    useradd --create-home --shell /usr/sbin/nologin --comment "Honcho server (managed by bb)" "$U"
    echo "Created the user $U."
  fi
  ctx
  if ! grep -q "^$U:" /etc/subuid 2>/dev/null || ! grep -q "^$U:" /etc/subgid 2>/dev/null; then
    fail "The user $U has no subordinate ids, which rootless podman needs. Add them (usermod --add-subuids and --add-subgids), then try again."
  fi
  if [ "$(loginctl show-user "$U" -p Linger --value 2>/dev/null || true)" != yes ]; then
    loginctl enable-linger "$U" >/dev/null 2>&1 || fail "Couldn't turn on lingering for $U. Run loginctl enable-linger $U on the server, then try again."
    echo "Turned on lingering for $U, so its services run without a login."
  fi
  i=0; while [ ! -S "$RT/bus" ] && [ "$i" -lt 30 ]; do sleep 1; i=$((i + 1)); done
  [ -S "$RT/bus" ] || fail "The service manager for $U didn't start."
  us mkdir -p "$QD" "$SD" "$BD"
  us chmod 700 "$SD" "$UHOME/.local/share/honcho" "$BD"
  echo "The user $U is ready."
  printf '{"ok":true}\n'
`);

/** Payload: lines "<quadlet|state> <name> <base64>". Writes each file 0600, owned by the user. */
export const WRITE_SCRIPT = script(String.raw`
  ctx
  us mkdir -p "$QD" "$SD" "$BD"
  us chmod 700 "$SD"
  n=0
  while read -r dir name b64; do
    [ -n "$dir" ] || continue
    case "$name" in "$P"*) ;; *) fail "A file name doesn't start with $P.";; esac
    case "$name" in *[!A-Za-z0-9._-]*|.*) fail "A file name has characters that aren't allowed.";; esac
    case "$dir" in quadlet) d="$QD";; state) d="$SD";; *) fail "A file has no known place.";; esac
    printf '%s' "$b64" | base64 -d | wfile "$d/$name"
    n=$((n + 1))
  done <<< "$PAYLOAD"
  echo "Wrote $n files."
  printf '{"ok":true,"files":%d}\n' "$n"
`);

/** A new server's secrets, generated here and written only into the 0600 env files. */
export const FRESH_ENV_SCRIPT = script(String.raw`
  ctx
  base="$SD/#{P}api.env.base"
  [ -f "$base" ] || fail "The settings template wasn't written."
  [ -e "$SD/#{P}api.env" ] && fail "An env file for $P already exists; bb won't overwrite it."
  pw=$(rnd 24); jwt=$(rnd 32); ek=$(rnd 16)
  { us cat "$base"; printf 'DB_CONNECTION_URI=postgresql+psycopg://honcho:%s@%sdb:5432/honcho\nAUTH_JWT_SECRET=%s\nEMBEDDING_LOCAL_API_KEY=%s\n' "$pw" "$P" "$jwt" "$ek"; } | wfile "$SD/#{P}api.env"
  printf 'POSTGRES_USER=honcho\nPOSTGRES_DB=honcho\nPOSTGRES_PASSWORD=%s\n' "$pw" | wfile "$SD/#{P}db.env"
  unset pw jwt ek
  us rm -f "$base"
  echo "Made a new database password and signing secret on the server."
  printf '{"ok":true}\n'
`);

/** $3.. images. */
export const PULL_SCRIPT = script(String.raw`
  ctx
  for img in "$@"; do
    echo "Downloading $img"
    pm pull -q "$img" >/dev/null 2>&1 || fail "Couldn't download $img."
  done
  printf '{"ok":true}\n'
`);

/** $3 = start|stop|restart, $4.. roles. */
export const UNITS_SCRIPT = script(String.raw`
  ctx; installed
  act="$1"; shift
  case "$act" in start|stop|restart) ;; *) fail "Unknown action.";; esac
  usc daemon-reload
  for r in "$@"; do
    case " $ROLES " in *" $r "*) ;; *) fail "Unknown service.";; esac
    usc "$act" "#{P}$r.service" || fail "Couldn't $act #{P}$r."
    echo "$act: #{P}$r"
  done
  printf '{"ok":true}\n'
`);

/** $3 seconds, $4 = with-embeddings|api-only. Waits for the API's /health (and TEI's). */
export const HEALTH_SCRIPT = script(String.raw`
  ctx; installed
  T="$1"; mode="$2"
  read -r H PORT <<< "$(apiaddr)"
  end=$(( $(date +%s) + T )); api=false; emb=false
  [ "$mode" = api-only ] && emb=true
  while [ "$(date +%s)" -lt "$end" ]; do
    if [ "$api" = false ]; then
      code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://$H:$PORT/health" 2>/dev/null || true)
      [ "$code" = 200 ] && { api=true; echo "The API answers on $H:$PORT."; }
    fi
    if [ "$emb" = false ] && [ "$api" = true ]; then
      if pm exec "#{P}api" python -c "import urllib.request; urllib.request.urlopen('http://#{P}embeddings:8081/health', timeout=5)" >/dev/null 2>&1; then emb=true; echo "The embedding model is loaded."; fi
    fi
    [ "$api" = true ] && [ "$emb" = true ] && break
    sleep 3
  done
  down=""
  for r in $ROLES; do st=$(usc is-active "#{P}$r.service" 2>/dev/null || true); [ "$st" = active ] || down="$down #{P}$r($st)"; done
  [ "$api" = true ] || fail "The API didn't pass its health check in time.#{down:+ Not running:$down}"
  [ "$emb" = true ] || fail "The embedding model didn't start in time.#{down:+ Not running:$down}"
  printf '{"ok":true,"host":%s,"port":%s}\n' "$(jstr "$H")" "$PORT"
`);

/** $3 port, $4 seconds. Waits until something answers 200 on 127.0.0.1:<port>/health (the old API after an undo). */
export const PORT_HEALTH_SCRIPT = script(String.raw`
  PORT="$1"; T="$2"
  case "$PORT" in ''|*[!0-9]*) fail "The port isn't valid.";; esac
  case "$T" in ''|*[!0-9]*) fail "The wait isn't valid.";; esac
  end=$(( $(date +%s) + T ))
  while [ "$(date +%s)" -lt "$end" ]; do
    code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
    if [ "$code" = 200 ]; then echo "The API answers on port $PORT."; printf '{"ok":true}\n'; return 0; fi
    sleep 3
  done
  fail "Nothing answered on port $PORT in time."
`);

/** $3 workspace. Mints a 10-minute admin key inside the API container, uses it once, and forgets it. */
export const WORKSPACE_SCRIPT = script(String.raw`
  ctx; installed
  WS="$1"
  case "$WS" in ''|*[!A-Za-z0-9_-]*) fail "The workspace name isn't valid.";; esac
  read -r H PORT <<< "$(apiaddr)"
  tok=$(pm exec "#{P}api" python scripts/generate_jwt.py --admin --expires 10m --print-only 2>/dev/null | tail -1) || fail "Couldn't make a temporary key on the server."
  code=$(printf 'header = "Authorization: Bearer %s"\n' "$tok" | curl -s -m 20 -o /dev/null -w '%{http_code}' -K - -H 'content-type: application/json' --data "{\"id\":\"$WS\"}" "http://$H:$PORT/v3/workspaces" || true)
  unset tok
  case "$code" in 200|201) ;; *) fail "The server didn't create the workspace (HTTP $code).";; esac
  echo "The workspace $WS is ready."
  printf '{"ok":true}\n'
`);

/** Mints an admin key on the server and checks it. Prints it on the last line only; the handler never logs it. */
export const KEY_SCRIPT = script(String.raw`
  ctx; installed
  read -r H PORT <<< "$(apiaddr)"
  tok=$(pm exec "#{P}api" python scripts/generate_jwt.py --admin --print-only 2>/dev/null | tail -1) || fail "Couldn't make the admin key on the server."
  case "$tok" in ''|*[!A-Za-z0-9._-]*) fail "The server made a key bb doesn't recognise.";; esac
  code=$(printf 'header = "Authorization: Bearer %s"\n' "$tok" | curl -s -m 20 -o /dev/null -w '%{http_code}' -K - -H 'content-type: application/json' --data '{}' "http://$H:$PORT/v3/workspaces/list" || true)
  [ "$code" = 200 ] || fail "The new admin key didn't work (HTTP $code)."
  printf '{"ok":true,"key":"%s"}\n' "$tok"
`);

/**
 * $3 = data|all. Stops the services and removes their service files,
 * containers, network, volumes and env files; all also removes this prefix's
 * backups. Only names with this exact prefix are touched.
 */
export const UNINSTALL_SCRIPT = script(String.raw`
  ctx
  mode="$1"
  case "$mode" in data|all) ;; *) fail "Unknown mode.";; esac
  for r in deriver api embeddings cache db; do usc stop "#{P}$r.service" >/dev/null 2>&1 || true; done
  usc stop "#{P}net-network.service" "#{P}db-volume.service" "#{P}cache-volume.service" "#{P}models-volume.service" >/dev/null 2>&1 || true
  for q in $QUADLETS; do us rm -f "$QD/$P$q"; done
  usc daemon-reload
  for r in deriver api embeddings cache db; do pm rm -f --ignore "$P$r" >/dev/null 2>&1 || true; done
  pm network rm -f "#{P}net" >/dev/null 2>&1 || true
  for v in db cache models; do pm volume rm -f "$P$v" >/dev/null 2>&1 || true; done
  for s in api.env db.env layout.json api.env.base; do us rm -f "$SD/$P$s"; done
  us rm -rf "$SD/#{P}previous"
  # A migration's rollback still needs the old services' recorded state after this.
  if [ "$mode" = all ]; then
    us rm -f "$SD/#{P}native-units.state"
    for f in "$BD"/*; do [ -e "$f" ] || continue; b=$(basename "$f"); if backupname "#{b%.files.tar}"; then us rm -f "$f"; fi; done
  fi
  echo "Removed the Honcho services for $P."
  printf '{"ok":true}\n'
`);

/** $3 label (backup|pre-upgrade|pre-restore). Dumps the database, plus a tar of the service and env files. */
export const DUMP_SCRIPT = script(String.raw`
  ctx; installed
  L="$1"
  case "$L" in backup|pre-upgrade|pre-restore) ;; *) fail "Unknown backup kind.";; esac
  us mkdir -p "$BD"; us chmod 700 "$BD"
  name="#{P}$L-$(date -u +%Y%m%dT%H%M%SZ).dump"; f="$BD/$name"
  trap 'us rm -f "$f" "$f.files.tar"' EXIT
  pm exec "#{P}db" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' 2>/dev/null | wfile "$f" || fail "The database dump failed."
  [ "$(us head -c 5 "$f")" = PGDMP ] || fail "The database dump came out empty."
  files=""
  for q in $QUADLETS; do [ -e "$QD/$P$q" ] && files="$files containers/systemd/$P$q"; done
  for s in api.env db.env layout.json; do [ -e "$SD/$P$s" ] && files="$files honcho/$P$s"; done
  us sh -c 'umask 077; tar -C "$1/.config" -cf "$2" $3' sh "$UHOME" "$f.files.tar" "$files"
  trap - EXIT
  bytes=$(stat -c %s "$f")
  echo "Saved the database to $f ($bytes bytes) and the service and env files next to it."
  printf '{"ok":true,"name":%s,"path":%s,"bytes":%s}\n' "$(jstr "$name")" "$(jstr "$f")" "$bytes"
`);

/** Lists this prefix's backups, newest first. Read-only. */
export const LIST_BACKUPS_SCRIPT = script(String.raw`
  ctx
  out=""
  for f in $(ls -1t "$BD" 2>/dev/null); do
    backupname "$f" || continue
    s=$(stat -c '%s %Y' "$BD/$f")
    out="$out#{out:+,}{\"name\":$(jstr "$f"),\"bytes\":#{s% *},\"at\":#{s#* }}"
  done
  printf '{"ok":true,"backups":[%s]}\n' "$out"
`);

/** $3 backup name, or latest:<label>. Replaces the database with the dump. The API and processor must be stopped. */
export const RESTORE_SCRIPT = script(String.raw`
  ctx; installed
  name="$1"
  case "$name" in latest:*)
    want="#{name#latest:}"; name=""
    for f in $(ls -1t "$BD" 2>/dev/null); do case "$f" in "$P$want"-*.dump) backupname "$f" && { name="$f"; break; };; esac; done
    [ -n "$name" ] || fail "There's no $want backup to restore.";;
  esac
  backupname "$name" || fail "That isn't one of this server's backups."
  f="$BD/$name"
  [ -f "$f" ] || fail "That backup isn't on the server."
  [ "$(us head -c 5 "$f")" = PGDMP ] || fail "That file isn't a database backup."
  for r in deriver api; do st=$(usc is-active "#{P}$r.service" 2>/dev/null || true); [ "$st" = active ] && fail "Stop the API and processor before restoring."; done
  pm exec "#{P}db" sh -c 'psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -c "DROP DATABASE IF EXISTS $POSTGRES_DB WITH (FORCE)" -c "CREATE DATABASE $POSTGRES_DB TEMPLATE template0"' >/dev/null 2>&1 || fail "Couldn't empty the database."
  us cat "$f" | pm exec -i "#{P}db" sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-privileges --exit-on-error' >/dev/null 2>&1 || fail "The restore failed. The database is incomplete; restore another backup."
  # The cache may still hold rows from before the restore.
  pm exec "#{P}cache" valkey-cli FLUSHALL >/dev/null 2>&1 || echo "Couldn't clear the cache; it refreshes by itself within minutes."
  echo "Restored the database from $name."
  printf '{"ok":true,"name":%s}\n' "$(jstr "$name")"
`);

/** Copies the current quadlets and env file into <prefix>previous, replacing what was there. */
export const SAVE_PREVIOUS_SCRIPT = script(String.raw`
  ctx; installed
  prev="$SD/#{P}previous"
  us rm -rf "$prev"; us mkdir -p "$prev"; us chmod 700 "$prev"
  for q in $QUADLETS; do [ -e "$QD/$P$q" ] && us cp -p "$QD/$P$q" "$prev/"; done
  for s in api.env db.env layout.json; do [ -e "$SD/$P$s" ] && us cp -p "$SD/$P$s" "$prev/"; done
  img=$(sed -n 's/^Image=//p' "$QD/#{P}api.container" | head -1)
  echo "Kept the current service files and env file (running $img)."
  printf '{"ok":true,"image":%s}\n' "$(jstr "$img")"
`);

/** Puts back what SAVE_PREVIOUS kept. */
export const RESTORE_PREVIOUS_SCRIPT = script(String.raw`
  ctx
  prev="$SD/#{P}previous"
  [ -d "$prev" ] || fail "There are no previous service files to go back to."
  for q in $QUADLETS; do [ -e "$prev/$P$q" ] && us cp -p "$prev/$P$q" "$QD/"; done
  for s in api.env db.env layout.json; do [ -e "$prev/$P$s" ] && us cp -p "$prev/$P$s" "$SD/"; done
  usc daemon-reload
  echo "Put the previous service files and env file back."
  printf '{"ok":true}\n'
`);

/** $3 role group (honcho|cache|embeddings), $4 image. Swaps the Image= line. */
export const SWAP_IMAGE_SCRIPT = script(String.raw`
  ctx; installed
  R="$1"; IMG="$2"
  case "$IMG" in ''|*[!A-Za-z0-9._/:@-]*) fail "The image name isn't valid.";; esac
  case "$R" in honcho) set -- api deriver;; cache) set -- cache;; embeddings) set -- embeddings;; *) fail "Unknown image.";; esac
  for r in "$@"; do
    f="$QD/$P$r.container"; [ -f "$f" ] || fail "The $r service file isn't there."
    us sed -i "s|^Image=.*|Image=$IMG|" "$f"
  done
  usc daemon-reload
  echo "Now using $IMG for: $*"
  printf '{"ok":true}\n'
`);

/** $3 port. Moves the published API port and records it. */
export const SET_PORT_SCRIPT = script(String.raw`
  ctx; installed
  PORT="$1"
  case "$PORT" in ''|*[!0-9]*) fail "The port isn't valid.";; esac
  us sed -i "s|^PublishPort=\([^:]*\):[0-9]*:8000\$|PublishPort=\1:$PORT:8000|" "$QD/#{P}api.container"
  [ -f "$SD/#{P}layout.json" ] && us sed -i "s|\"apiPort\": [0-9]*|\"apiPort\": $PORT|" "$SD/#{P}layout.json"
  usc daemon-reload
  echo "The API now listens on port $PORT."
  printf '{"ok":true}\n'
`);

// ---- Migration from native-systemd (Q66) ----------------------------------

/**
 * Helpers for reading the old env file ($E) and reaching the old database.
 * Values are read into shell variables and never printed. The database
 * password goes into a 0600 pgpass file, never into a command line.
 */
const NATIVE = String.raw`
  envget() { awk -v k="$1" 'BEGIN { q = sprintf("%c", 39) } { line = $0; sub(/^[ \t]*export[ \t]+/, "", line) } index(line, k "=") == 1 { v = substr(line, length(k) + 2) } END { gsub(/^[ \t]+|[ \t]+$/, "", v); if (v ~ /^".*"$/ || v ~ ("^" q ".*" q "$")) v = substr(v, 2, length(v) - 2); print v }' "$E"; }
  sysc() { if [ "$S" = user ]; then XDG_RUNTIME_DIR="/run/user/$MYUID" systemctl --user "$@"; else systemctl "$@"; fi; }
  pgsetup() {
    local uri; uri=$(envget DB_CONNECTION_URI)
    local re='^postgres(ql)?(\+[a-z0-9]+)?://([^:@/]+)(:([^@]*))?@([^:/?]+)(:([0-9]+))?/([^?]+)'
    [[ "$uri" =~ $re ]] || fail "The old database address isn't in a form bb understands."
    PGU=#{BASH_REMATCH[3]}; PGW=#{BASH_REMATCH[5]}; PGH=#{BASH_REMATCH[6]}; PGPT=#{BASH_REMATCH[8]:-5432}; PGD=#{BASH_REMATCH[9]}
    PGW=$(printf '%b' "#{PGW//%/\\x}")
    unset uri
    PASSD=$(us mktemp -d); PASSF="$PASSD/pgpass"
    trap 'us rm -rf "$PASSD"' EXIT
    esc() { local s=#{1//\\/\\\\}; printf '%s' "#{s//:/\\:}"; }
    printf '%s:%s:%s:%s:%s\n' "$(esc "$PGH")" "$PGPT" "$(esc "$PGD")" "$(esc "$PGU")" "$(esc "$PGW")" | wfile "$PASSF"
    unset PGW
  }
  # Runs pg_dump or psql against the old database: the server's own tools when it has them, else the layout's image.
  pgrun() {
    local tool="$1"; shift; local bin
    bin=$(command -v "$tool" 2>/dev/null || ls -d /usr/pgsql-*/bin/"$tool" /usr/lib/postgresql/*/bin/"$tool" 2>/dev/null | sort -V | tail -1 || true)
    if [ -n "$bin" ]; then
      us env PGPASSFILE="$PASSF" PGHOST="$PGH" PGPORT="$PGPT" PGUSER="$PGU" PGDATABASE="$PGD" "$bin" "$@"
    else
      pm run --rm -i --network host --label io.bb.honcho=1 -v "$PASSF:/tmp/pgpass:ro,Z" -e PGPASSFILE=/tmp/pgpass -e PGHOST="$PGH" -e PGPORT="$PGPT" -e PGUSER="$PGU" -e PGDATABASE="$PGD" "$PGIMG" "$tool" "$@"
    fi
  }
  counts() { printf 'SELECT (SELECT count(*) FROM workspaces) || chr(32) || (SELECT count(*) FROM messages)'; }
`;

/** $3 env file, $4 scope (system|user), $5 old port, $6 temp port, $7 embedding model, $8.. native units. Read-only. */
export const NATIVE_CHECK_SCRIPT = script(String.raw`
  E="$1"; S="$2"; OLD="$3"; TMP="$4"; MODEL="$5"; shift 5
  ${NATIVE}
  case "$S" in system|user) ;; *) fail "Unknown unit scope.";; esac
  [ -r "$E" ] || fail "bb can't read the old env file $E."
  [ -n "$(envget DB_CONNECTION_URI)" ] || fail "The old env file has no DB_CONNECTION_URI."
  [ -n "$(envget AUTH_JWT_SECRET)" ] || echo "The old server has no AUTH_JWT_SECRET; the new one will run the same way."
  for u in "$@"; do sysc cat "$u" >/dev/null 2>&1 || fail "The old service $u isn't installed."; done
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$OLD/health" 2>/dev/null || true)
  [ "$code" = 200 ] || fail "The old API isn't answering on port $OLD."
  if command -v ss >/dev/null 2>&1 && ss -Htln 2>/dev/null | awk '{ print $4 }' | grep -Eq ":$TMP\$"; then fail "Port $TMP is already in use on the server."; fi
  command -v podman >/dev/null 2>&1 || fail "Podman isn't installed on the server."
  if id -u "$U" >/dev/null 2>&1; then
    notclash
    ctx
    if [ -e "$QD/#{P}api.container" ]; then fail "A Honcho podman server named $P already exists for $U."; fi
  elif [ "$MYUID" != 0 ]; then fail "The user $U doesn't exist, and creating it needs root on the server."; fi
  base=$(envget EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL)
  local_emb=false
  case "$base" in http://127.0.0.1*|http://localhost*|http://\[::1\]*) local_emb=true;; esac
  if [ "$local_emb" = true ] && [ "$(envget EMBEDDING_MODEL_CONFIG__MODEL)" != "$MODEL" ]; then
    fail "The old server's local embedding model isn't the one the new server would run, so search would break. Pick the same model."
  fi
  dropped=$(awk 'BEGIN { q = sprintf("%c", 39) } { line = $0; sub(/^[ \t]*export[ \t]+/, "", line) } match(line, /^[A-Z][A-Z0-9_]*=/) { k = substr(line, 1, RLENGTH - 1); v = substr(line, RLENGTH + 1); gsub(/^["\047 ]+/, "", v); if (v ~ /^\//) print k }' "$E" | sort -u | tr '\n' ' ')
  names=""; for d in $dropped; do names="$names#{names:+,}$(jstr "$d")"; done
  echo "The old server is reachable and its settings can be copied."
  printf '{"ok":true,"embeddingsLocal":%s,"dropped":[%s]}\n' "$local_emb" "$names"
`);

/**
 * $3 scope, $4 = stop|switch|restore, $5.. units. Records unit states before stop, puts them back on
 * restore. Without units, switch takes them from the record (undoing a move's undo).
 */
export const NATIVE_UNITS_SCRIPT = script(String.raw`
  S="$1"; act="$2"; shift 2
  ${NATIVE}
  ctx
  case "$S" in system|user) ;; *) fail "Unknown unit scope.";; esac
  state="$SD/#{P}native-units.state"
  for u in "$@"; do
    case "$u" in *[!A-Za-z0-9@._-]*) fail "Not a unit name.";; esac
    case "$u" in *.service|*.timer) ;; *) fail "Not a unit name.";; esac
  done
  case "$act" in
    stop)
      us mkdir -p "$SD"
      { for u in "$@"; do printf '%s %s %s\n' "$u" "$(sysc is-enabled "$u" 2>/dev/null || true)" "$(sysc is-active "$u" 2>/dev/null || true)"; done; } | wfile "$state"
      for u in "$@"; do case "$u" in *.service) sysc stop "$u"; echo "Stopped $u.";; esac; done ;;
    switch)
      [ -f "$state" ] || fail "bb has no record of the old services' state."
      if [ "$#" -eq 0 ]; then set -- $(awk '{ print $1 }' "$state" | grep -E '^[A-Za-z0-9@._-]+[.](service|timer)$' || true); fi
      for u in "$@"; do sysc disable --now "$u" >/dev/null 2>&1 || sysc disable "$u" >/dev/null 2>&1 || true; echo "Turned off $u (still installed)."; done ;;
    restore)
      [ -f "$state" ] || fail "bb has no record of the old services' state."
      while read -r u en ac; do
        [ -n "$u" ] || continue
        case "$en" in enabled) sysc enable "$u" >/dev/null 2>&1 || true;; esac
        case "$ac" in active) sysc start "$u" || fail "Couldn't start $u again."; echo "Started $u again.";; esac
      done < "$state" ;;
    *) fail "Unknown action.";;
  esac
  printf '{"ok":true}\n'
`);

/** $3 env file, $4 postgres image (used when the server has no pg_dump). Dumps the old database. */
export const NATIVE_DUMP_SCRIPT = script(String.raw`
  E="$1"; PGIMG="$2"; S=system
  ${NATIVE}
  ctx
  [ -r "$E" ] || fail "bb can't read the old env file $E."
  us mkdir -p "$BD"; us chmod 700 "$BD"
  pgsetup
  name="#{P}migrate-$(date -u +%Y%m%dT%H%M%SZ).dump"; f="$BD/$name"
  pgrun pg_dump -Fc 2>/dev/null | wfile "$f" || { us rm -f "$f"; fail "The old database dump failed."; }
  [ "$(us head -c 5 "$f")" = PGDMP ] || { us rm -f "$f"; fail "The old database dump came out empty."; }
  bytes=$(stat -c %s "$f")
  echo "Saved the old database to $f ($bytes bytes)."
  printf '{"ok":true,"name":%s,"bytes":%s}\n' "$(jstr "$name")" "$bytes"
`);

/**
 * $3 env file. Builds the new API env file from the old one on the server:
 * every setting is copied (secrets included) except the layout's own
 * (database, cache), values that are paths on the old machine, and the local
 * embedding address, which now points at the new embeddings container.
 */
export const MIGRATE_ENV_SCRIPT = script(String.raw`
  E="$1"; S=system
  ${NATIVE}
  ctx
  [ -r "$E" ] || fail "bb can't read the old env file $E."
  [ -e "$SD/#{P}api.env" ] && fail "An env file for $P already exists; bb won't overwrite it."
  base=$(envget EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL)
  local_emb=0; case "$base" in http://127.0.0.1*|http://localhost*|http://\[::1\]*) local_emb=1;; esac
  pw=$(rnd 24)
  {
    printf '# Copied from %s by bb on %s. The database, cache and local embedding settings point at the new containers.\n' "$E" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    awk -v emb="$local_emb" 'BEGIN { q = sprintf("%c", 39); split("DB_CONNECTION_URI CACHE_URL CACHE_ENABLED POSTGRES_PASSWORD", d, " "); for (i in d) drop[d[i]] = 1 }
      { line = $0; sub(/^[ \t]*export[ \t]+/, "", line) }
      !match(line, /^[A-Z][A-Z0-9_]*=/) { next }
      { k = substr(line, 1, RLENGTH - 1); v = substr(line, RLENGTH + 1); gsub(/^[ \t]+|[ \t]+$/, "", v)
        if (v ~ /^".*"$/ || v ~ ("^" q ".*" q "$")) v = substr(v, 2, length(v) - 2)
        if (k in drop) next
        if (emb == 1 && k == "EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL") next
        if (v ~ /^\//) next
        last[k] = v; if (!(k in seen)) { seen[k] = 1; order[++n] = k } }
      END { for (i = 1; i <= n; i++) print order[i] "=" last[order[i]] }' "$E"
    printf 'DB_CONNECTION_URI=postgresql+psycopg://honcho:%s@%sdb:5432/honcho\nCACHE_URL=redis://%scache:6379/0?suppress=true\nCACHE_ENABLED=true\n' "$pw" "$P" "$P"
    [ "$local_emb" = 1 ] && printf 'EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL=http://%sembeddings:8081/v1\n' "$P"
    true
  } | wfile "$SD/#{P}api.env"
  printf 'POSTGRES_USER=honcho\nPOSTGRES_DB=honcho\nPOSTGRES_PASSWORD=%s\n' "$pw" | wfile "$SD/#{P}db.env"
  unset pw
  n=$(us grep -c '^[A-Z]' "$SD/#{P}api.env")
  echo "Wrote the new env file on the server ($n settings). No value left the server."
  printf '{"ok":true,"settings":%s}\n' "$n"
`);

/** $3 env file, $4 postgres image. Compares workspace and message counts between the old and new databases. */
export const VERIFY_SCRIPT = script(String.raw`
  E="$1"; PGIMG="$2"; S=system
  ${NATIVE}
  ctx; installed
  pgsetup
  old=$(pgrun psql -X -A -t -q -c "$(counts)" 2>/dev/null | tr -d '\r' | tail -1) || fail "Couldn't count the old database."
  new=$(pm exec "#{P}db" sh -c 'psql -X -A -t -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"' sh "$(counts)" 2>/dev/null | tr -d '\r' | tail -1) || fail "Couldn't count the new database."
  read -r ow om <<< "$old"; read -r nw nm <<< "$new"
  case "$ow$om$nw$nm" in ''|*[!0-9]*) fail "The counts didn't come back as numbers.";; esac
  echo "Old: $ow workspaces, $om messages. New: $nw workspaces, $nm messages."
  [ "$ow" = "$nw" ] && [ "$om" = "$nm" ] || fail "The new database doesn't match the old one."
  printf '{"ok":true,"workspaces":%s,"messages":%s}\n' "$nw" "$nm"
`);
