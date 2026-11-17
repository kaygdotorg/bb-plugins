// Server scripts for the model settings (Q68) and key rotation (Q69). Each runs over
// `bash -s` with its arguments as $1.. and prints one JSON object on its last line.
// Every script body is a `main` function called on one line, so bash has parsed the
// whole script before it runs: a script that reads data from stdin (`read`) gets the
// data appended after the script (Runner `input`), never the script's own lines.
//
// Env file values never leave the server, except the non-secret model fields named in
// MODEL_JOBS x MODEL_FIELDS below. A secret-looking name (SECRET_NAME) is never printed
// with its value, even when it is allowlisted; only whether it is set.

/** One job the server runs a model for, in plain words, and its env prefix. */
export interface ModelJob {
  id: string;
  label: string;
  hint: string;
  /** e.g. "DERIVER_MODEL_CONFIG__". null: the job has no model of its own (it shares `sharesWith`). */
  prefix: string | null;
  kind: "text" | "embedding" | "none";
  sharesWith?: string;
  /** Extra non-secret top-level variables shown with the job. */
  extra?: string[];
}

const LEVELS = ["minimal", "low", "medium", "high", "max"] as const;
const LEVEL_WORDS: Record<(typeof LEVELS)[number], string> = { minimal: "minimal", low: "low", medium: "medium", high: "high", max: "most" };

/** Honcho 3.6 jobs. Upstream: src/config.py (DeriverSettings, DialecticSettings.LEVELS, SummarySettings, DreamSettings, EmbeddingSettings). */
export const MODEL_JOBS: readonly ModelJob[] = [
  { id: "processing", label: "Processing", hint: "Reads new messages and works out what to remember.", prefix: "DERIVER_MODEL_CONFIG__", kind: "text", extra: ["DERIVER_ENABLED"] },
  ...LEVELS.map((level): ModelJob => ({
    id: `answers-${level}`, label: `Answers, ${LEVEL_WORDS[level]} reasoning`,
    hint: level === "low" ? "Answers questions about you. bb asks at this level unless an assistant asks for more." : "Answers questions about you at this reasoning level.",
    prefix: `DIALECTIC_LEVELS__${level}__MODEL_CONFIG__`, kind: "text", extra: [`DIALECTIC_LEVELS__${level}__MAX_OUTPUT_TOKENS`],
  })),
  { id: "summaries", label: "Summaries", hint: "Writes the short and long summary of each chat.", prefix: "SUMMARY_MODEL_CONFIG__", kind: "text", extra: ["SUMMARY_ENABLED"] },
  { id: "consolidation-deduction", label: "Consolidation, checking facts", hint: "Runs in the background, merging and correcting what it learned.", prefix: "DREAM_DEDUCTION_MODEL_CONFIG__", kind: "text", extra: ["DREAM_ENABLED"] },
  { id: "consolidation-induction", label: "Consolidation, finding patterns", hint: "Runs in the background, finding patterns across what it learned.", prefix: "DREAM_INDUCTION_MODEL_CONFIG__", kind: "text" },
  { id: "profile-card", label: "Profile card", hint: "The short card about you is rewritten during consolidation, with its models.", prefix: null, kind: "none", sharesWith: "consolidation-deduction", extra: ["PEER_CARD_ENABLED"] },
  { id: "embeddings", label: "Embeddings", hint: "Turns text into numbers for search.", prefix: "EMBEDDING_MODEL_CONFIG__", kind: "embedding", extra: ["EMBED_MESSAGES", "EMBEDDING_VECTOR_DIMENSIONS"] },
];

/** Non-secret fields printed with their values (suffixes after the job prefix). */
export const MODEL_FIELDS = [
  "TRANSPORT", "MODEL", "OVERRIDES__BASE_URL", "TEMPERATURE", "MAX_OUTPUT_TOKENS", "THINKING_EFFORT",
  "STRUCTURED_OUTPUT_MODE", "MAX_BATCH_SIZE", "DIMENSIONS_MODE", "FALLBACK__MODEL", "FALLBACK__TRANSPORT",
] as const;
export type ModelField = (typeof MODEL_FIELDS)[number];
/** Names a variable that holds the job's key. Its value is shown only when it is another variable's name. */
export const KEY_REF_FIELD = "OVERRIDES__API_KEY_ENV";
/** Per-transport global base URLs (LLMSettings). */
export const GLOBAL_FIELDS = ["LLM_OPENAI_BASE_URL", "LLM_ANTHROPIC_BASE_URL", "LLM_GEMINI_BASE_URL"] as const;
/** Provider keys Honcho reads by default for each transport. */
export const TRANSPORT_KEYS: Record<string, string> = { openai: "LLM_OPENAI_API_KEY", anthropic: "LLM_ANTHROPIC_API_KEY", gemini: "LLM_GEMINI_API_KEY" };

/** Anything that looks like a credential. MAX_OUTPUT_TOKENS is not one (TOKEN must end a word). */
export const SECRET_NAME = /KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|(?:^|_)TOKEN(?:_|$)|(?:^|_)AUTH(?:_|$)|_URI$|^DB_CONNECTION|^CACHE_URL$/;

/** Every variable whose value the read script may print. */
export function printableNames(): string[] {
  const names = new Set<string>(GLOBAL_FIELDS);
  for (const job of MODEL_JOBS) {
    if (job.prefix) for (const f of MODEL_FIELDS) names.add(job.prefix + f);
    for (const e of job.extra ?? []) names.add(e);
  }
  return [...names].filter((n) => !SECRET_NAME.test(n)).sort();
}

/** Every variable whose value names another variable (the job's key). */
export function keyRefNames(): string[] {
  return MODEL_JOBS.flatMap((j) => (j.prefix ? [j.prefix + KEY_REF_FIELD] : []));
}

// ---------- shared python (stdlib only, run with -I) ----------

/** Parses and rewrites an env file, keeping every other line exactly as it was. */
const ENV_PY = String.raw`
import json, os, re, sys, tempfile
LINE = re.compile(r'^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$')
def parse(text):
    out = {}
    for line in text.splitlines():
        m = LINE.match(line)
        if not m:
            continue
        v = m.group(2).strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
            v = v[1:-1]
        out[m.group(1)] = v
    return out
def rewrite(path, set_values, unset_names):
    with open(path, "r", encoding="utf-8") as fh:
        text = fh.read()
    lines = text.splitlines()
    seen = set()
    kept = []
    for line in lines:
        m = LINE.match(line)
        name = m.group(1) if m else None
        if name in unset_names:
            continue
        if name in set_values:
            if name in seen:
                continue
            seen.add(name)
            kept.append(name + "=" + set_values[name])
            continue
        kept.append(line)
    for name in set_values:
        if name not in seen:
            kept.append(name + "=" + set_values[name])
    st = os.stat(path)
    fd, tmp = tempfile.mkstemp(prefix=".honcho-env-", dir=os.path.dirname(path) or ".")
    try:
        os.fchmod(fd, st.st_mode & 0o777)
        try:
            os.fchown(fd, st.st_uid, st.st_gid)
        except PermissionError:
            pass
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write("\n".join(kept) + "\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
`;

const NAME_PY = String.raw`
NAME = re.compile(r'^[A-Z][A-Za-z0-9_]{0,127}$')
BAD_VALUE = re.compile(r'[\r\n\x00]')
`;

// ---------- read ----------

const READ_PY = String.raw`${ENV_PY}
PRINTABLE = set(json.loads(sys.argv[2]))
KEY_REFS = set(json.loads(sys.argv[3]))
SECRET = re.compile(sys.argv[4])
SAFE = re.compile(r'^[A-Za-z0-9._:/@+=,~ \[\]"-]{0,300}$')
LOOKS_SECRET = re.compile(r'(^sk-|^eyJ|[A-Za-z0-9]{32,})')
REF = re.compile(r'^[A-Z][A-Z0-9_]{0,127}$')
try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        env = parse(fh.read())
except OSError:
    print(json.dumps({"ok": False, "error": "unreadable"}))
    sys.exit(0)
USERINFO = re.compile(r'://[^/?#]*@')
secret_values = [v for n, v in env.items() if SECRET.search(n) and len(v) >= 6]
def leaks(value):
    return bool(USERINFO.search(value)) or any(s in value for s in secret_values)
values, hidden, secrets, refs = {}, [], {}, {}
for name, value in env.items():
    if name in KEY_REFS:
        ref = value if REF.match(value) and value in env else None
        refs[name] = {"ref": ref, "refSet": bool(ref and env.get(ref))}
        continue
    if SECRET.search(name):
        secrets[name] = bool(value)
        continue
    if name in PRINTABLE:
        if SAFE.match(value) and not LOOKS_SECRET.search(value) and not leaks(value):
            values[name] = value
        else:
            hidden.append(name)
auth = env.get("AUTH_USE_AUTH", "").strip().lower() in ("1", "true", "yes", "on")
print(json.dumps({"ok": True, "values": values, "hidden": sorted(hidden), "secrets": secrets, "keyRefs": refs, "authOn": auth}))
`;

/** $1 = env file. Prints {ok, values, hidden, secrets: {name: isSet}, keyRefs, authOn}. */
export const MODELS_READ_SCRIPT = `set -u
PY=$(cat <<'HONCHO_PY'
${READ_PY}
HONCHO_PY
)
main() {
  local f="$1"
  if [ ! -f "$f" ]; then echo '{"ok":false,"error":"missing"}'; return 0; fi
  if ! command -v python3 >/dev/null 2>&1; then echo '{"ok":false,"error":"no-python"}'; return 0; fi
  python3 -I -c "$PY" "$f" '${JSON.stringify(printableNames())}' '${JSON.stringify(keyRefNames())}' '${SECRET_NAME.source}'
}
main "$@"; exit $?`;

// ---------- backup / restore ----------

/** $1 = env file. Copies it to <file>.bak-<UTC stamp>, mode 0600, same owner. Prints {ok, backup}. */
export const ENV_BACKUP_SCRIPT = `set -u
main() {
  local f="$1"
  if [ ! -f "$f" ]; then echo '{"ok":false,"error":"missing"}'; return 0; fi
  local stamp; stamp=$(date -u +%Y%m%dT%H%M%SZ)
  local b="$f.bak-$stamp"
  local n=0
  while [ -e "$b" ]; do n=$((n+1)); b="$f.bak-$stamp-$n"; done
  ( umask 077; cp -p -- "$f" "$b" ) || { echo '{"ok":false,"error":"copy"}'; return 0; }
  chmod 600 -- "$b"
  printf '{"ok":true,"backup":"%s"}\\n' "$b"
}
main "$@"; exit $?`;

/** $1 = env file, $2 = a backup made by ENV_BACKUP_SCRIPT. Puts it back atomically. Prints {ok}. */
export const ENV_RESTORE_SCRIPT = `set -u
main() {
  local f="$1" b="$2"
  case "$b" in "$f".bak-*) ;; *) echo '{"ok":false,"error":"not-a-backup"}'; return 0;; esac
  case "$b" in */../*|*/./*) echo '{"ok":false,"error":"not-a-backup"}'; return 0;; esac
  if [ ! -f "$b" ]; then echo '{"ok":false,"error":"missing"}'; return 0; fi
  local t="$f.restore-$$"
  ( umask 077; cp -p -- "$b" "$t" ) && mv -f -- "$t" "$f" || { rm -f -- "$t"; echo '{"ok":false,"error":"copy"}'; return 0; }
  echo '{"ok":true}'
}
main "$@"; exit $?`;

// ---------- write ----------

const WRITE_PY = String.raw`${ENV_PY}${NAME_PY}
data = json.loads(sys.stdin.readline() or "{}")
set_values = data.get("set") or {}
unset_names = set(data.get("unset") or [])
for name, value in set_values.items():
    if not NAME.match(name) or not isinstance(value, str) or BAD_VALUE.search(value):
        print(json.dumps({"ok": False, "error": "bad-input"}))
        sys.exit(0)
for name in unset_names:
    if not NAME.match(name):
        print(json.dumps({"ok": False, "error": "bad-input"}))
        sys.exit(0)
try:
    rewrite(sys.argv[1], set_values, unset_names)
except OSError:
    print(json.dumps({"ok": False, "error": "write"}))
    sys.exit(0)
print(json.dumps({"ok": True, "changed": sorted(set(set_values) | unset_names)}))
`;

/**
 * $1 = env file. stdin (Runner input): one JSON line {set: {NAME: value}, unset: [NAME]}.
 * Edits only those variables and keeps every other line; writes atomically with the
 * file's mode and owner. Prints {ok, changed: [names]}: names only, never values.
 */
export const ENV_WRITE_SCRIPT = `set -u
PY=$(cat <<'HONCHO_PY'
${WRITE_PY}
HONCHO_PY
)
main() {
  local f="$1" data=""
  IFS= read -r data || true
  if [ ! -f "$f" ]; then echo '{"ok":false,"error":"missing"}'; return 0; fi
  if ! command -v python3 >/dev/null 2>&1; then echo '{"ok":false,"error":"no-python"}'; return 0; fi
  printf '%s\\n' "$data" | python3 -I -c "$PY" "$f"
}
main "$@"; exit $?`;

// ---------- restart ----------

/**
 * $1 = layout (native-systemd | podman), $2.. = unit names. Restarts them, then waits up to
 * 90 s for every one to be active. Prints {ok, states: {unit: state}}.
 */
export const SERVICES_RESTART_SCRIPT = `set -u
main() {
  local layout="$1"; shift
  local sc=(systemctl)
  if [ "$layout" = podman ]; then
    export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
    sc=(systemctl --user)
  elif [ "$layout" != native-systemd ]; then echo '{"ok":false,"error":"layout"}'; return 0; fi
  local u
  for u in "$@"; do
    case "$u" in *[!A-Za-z0-9@._-]*|"") echo '{"ok":false,"error":"unit"}'; return 0;; esac
  done
  "\${sc[@]}" restart -- "$@" >/dev/null 2>&1 || true
  local i all states
  for i in $(seq 1 45); do
    all=1; states=""
    for u in "$@"; do
      s=$("\${sc[@]}" is-active -- "$u" 2>/dev/null || true)
      [ "$s" = active ] || all=0
      states="$states\${states:+,}\\"$u\\":\\"\${s:-unknown}\\""
    done
    [ "$all" = 1 ] && break
    sleep 2
  done
  if [ "$all" = 1 ]; then printf '{"ok":true,"states":{%s}}\\n' "$states"; else printf '{"ok":false,"error":"not-active","states":{%s}}\\n' "$states"; fi
}
main "$@"; exit $?`;

// ---------- rotate keys ----------

const ROTATE_PY = String.raw`${ENV_PY}
import base64, hashlib, hmac, secrets as pysecrets, datetime
WS = re.compile(r'^[A-Za-z0-9_-]{1,200}$')
path = sys.argv[1]
workspaces = [w for w in sys.argv[2:] if WS.match(w)]
new_secret = (sys.stdin.readline() or "").strip()
if not re.match(r'^[0-9a-f]{64}$', new_secret):
    new_secret = pysecrets.token_hex(32)
try:
    with open(path, "r", encoding="utf-8") as fh:
        env = parse(fh.read())
except OSError:
    print(json.dumps({"ok": False, "error": "unreadable"}))
    sys.exit(0)
if env.get("AUTH_USE_AUTH", "").strip().lower() not in ("1", "true", "yes", "on"):
    print(json.dumps({"ok": False, "error": "auth-off"}))
    sys.exit(0)
def b64(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
def sign(claims):
    # The same token Honcho's own create_jwt makes (PyJWT, HS256, compact JSON).
    header = b64(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    payload = b64(json.dumps(claims, separators=(",", ":")).encode())
    sig = hmac.new(new_secret.encode("utf-8"), (header + "." + payload).encode("ascii"), hashlib.sha256).digest()
    return header + "." + payload + "." + b64(sig)
now = datetime.datetime.now(datetime.timezone.utc).isoformat()
admin = sign({"t": now, "ad": True})
keys = {w: sign({"t": now, "w": w}) for w in workspaces}
try:
    rewrite(path, {"AUTH_JWT_SECRET": new_secret}, set())
except OSError:
    print(json.dumps({"ok": False, "error": "write"}))
    sys.exit(0)
print(json.dumps({"ok": True, "admin": admin, "workspaces": keys}))
`;

/**
 * $1 = env file, $2.. = workspace names. Sets a new AUTH_JWT_SECRET (openssl rand, or
 * python's secrets when openssl is missing), then signs a new admin key and one workspace
 * key per name with it, as Honcho's src/security.py does ({t, ad} and {t, w}, HS256).
 * Prints {ok, admin, workspaces: {name: key}}. That line holds keys: the caller hands
 * them to the secret output only and never logs this script's output.
 */
export const ROTATE_SECRET_SCRIPT = `set -u
PY=$(cat <<'HONCHO_PY'
${ROTATE_PY}
HONCHO_PY
)
main() {
  local f="$1"; shift
  if [ ! -f "$f" ]; then echo '{"ok":false,"error":"missing"}'; return 0; fi
  if ! command -v python3 >/dev/null 2>&1; then echo '{"ok":false,"error":"no-python"}'; return 0; fi
  local s=""
  if command -v openssl >/dev/null 2>&1; then s=$(openssl rand -hex 32 2>/dev/null || true); fi
  printf '%s\\n' "$s" | python3 -I -c "$PY" "$f" "$@"
}
main "$@"; exit $?`;
