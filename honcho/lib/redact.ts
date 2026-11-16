export const REDACTED = "[REDACTED]";
export interface RedactionOptions {
  /** All config credentials and bb-secrets values, supplied by the caller. */
  deny?: Iterable<string>;
  patterns?: readonly RegExp[];
}
export interface RedactionResult { text: string; count: number }

function entropy(text: string): number {
  const frequencies = new Map<string, number>();
  for (const c of text) frequencies.set(c, (frequencies.get(c) ?? 0) + 1);
  return [...frequencies.values()].reduce((sum, n) => {
    const p = n / text.length;
    return sum - p * Math.log2(p);
  }, 0);
}

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const BB_ID = /^(?:thr|evt|env|proj|turn|creq)_[a-z\d]+$/i;

/** Share of the token covered by dictionary-like words (`src`, `Button`, `index`): high for
 * identifiers and paths, low for random keys. */
function wordy(value: string): boolean {
  const letters = value.replace(/[\/+=_-]/g, "");
  const covered = (letters.match(/[A-Z]?[a-z]{2,}|[A-Z]{2,}(?![a-z])/g) ?? []).reduce((n, w) => n + w.length, 0);
  return letters.length > 0 && covered / letters.length >= 0.7;
}
/** A `-`/`_` joined identifier (`infraternal-main-handover-2026-11-15`, `BRIEF_COMMON_v2`): nearly
 * every part is a plain word, a number or a short tag like `v2`, `k8s`, `r3`. Random base64url
 * has mixed-case parts and fails. */
function identifier(value: string, tags = /^[a-z]+\d+[a-z\d]*$|^\d+[a-z]+\d*$/): boolean {
  const parts = value.split(/[-_]+/).filter(Boolean);
  if (parts.length < 2) return false;
  let covered = 0;
  for (const part of parts) {
    if (/^(?:[a-z]{2,}|[A-Z][a-z]+|[A-Z]{2,}|[A-Z][a-z]+[A-Z][a-z]+|\d+)$/.test(part) || (part.length <= 4 && tags.test(part))) covered += part.length;
  }
  return covered / parts.join("").length >= 0.75;
}
/** One run of a path or file name between separators: a word-like segment is never a secret. */
function pathSegment(value: string): boolean {
  return wordy(value) || identifier(value, /^[A-Za-z]{1,4}\d+[A-Za-z\d]*$|^\d+[A-Za-z]+\d*$/);
}
const PATH_START = /^["'`(\[<]*(?:(?:~|\.{1,2})?[\/\\]|[A-Za-z]:[\\/]|[a-z][a-z\d+.-]*:\/\/|@[\w.-]+\/)/;
/** A whitespace-delimited word shaped like a path, URL, git ref or file name. Credential URLs are
 * collected separately before this runs. */
function pathLike(word: string): boolean {
  if (PATH_START.test(word)) return true;
  const w = word.replace(/^[^\w~./\\@]+|[^\w/\\]+$/g, "");
  if (/[\/\\]/.test(w)) {
    const segments = w.split(/[\/\\.]+/).filter(Boolean);
    const total = segments.join("").length;
    return total > 0 && segments.filter(pathSegment).join("").length / total >= 0.5;
  }
  // File name: `calternal-HANDOVER-2026.md`.
  return /^[\w-]+(?:\.[\w-]+)*\.[A-Za-z\d]{1,6}$/.test(w) && /\.[A-Za-z]/.test(w);
}

/** base64 that decodes to readable text is an encoded string in code, not a key. */
function decodesToText(value: string): boolean {
  const bytes = Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (bytes.length < 12) return false;
  let printable = 0;
  for (const b of bytes) if ((b >= 32 && b < 127) || b === 9 || b === 10 || b === 13) printable++;
  return printable / bytes.length >= 0.9;
}
/** A hex digest or git object id the text itself labels as one. */
function labelledHex(before: string): boolean {
  return /(?:\b(?:sha(?:1|256|384|512)?|md5|blake2b?|digest|checksum|integrity|commit|rev(?:ision)?|object|blob|tree|HEAD|git|merge|cherry-pick|revert)\b[^\n]{0,24}|@sha256:|sha256-)$/i.test(before);
}

/** Context-free entropy check. Known id shapes stay: uuids, bb ids, 40-hex git object ids, and
 * hex the text labels as a digest or commit. Long hex (>= 32, e.g. `openssl rand -hex`) and
 * base64 (>= 24) are masked when they look random: high entropy, not words, not encoded text. */
function tokenLike(value: string, before: string): boolean {
  if (UUID.test(value) || BB_ID.test(value)) return false;
  if (/^[a-f\d]+$/i.test(value)) {
    if (value.length < 32 || value.length === 40 || labelledHex(before)) return false;
    return /\d/.test(value) && /[a-f]/i.test(value) && entropy(value) >= 3;
  }
  if (value.length < 24 || entropy(value) < 3.5) return false;
  if (/^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)/.test(value)) return true;
  if (!/[A-Z]/.test(value) || !/[a-z]/.test(value) || !/\d/.test(value)) return false;
  if (/[_-]/.test(value)) return !wordy(value) && !identifier(value);
  // No separators: plain base64. Paths and identifiers are wordy; encoded text decodes to text.
  return entropy(value) >= 3.8 && !wordy(value) && !decodesToText(value);
}

/** Names whose values are credentials: anything with token/secret/password/passwd/credential in it. */
const SECRET_NAME = String.raw`[A-Za-z_][\w-]*?(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY)[\w-]*|(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY)[\w-]*`;
/** Names ending in a KEY component (ANTHROPIC_KEY, X-Api-Key, accessKey, key): only key-shaped values count. */
const KEY_NAME = String.raw`(?:[A-Za-z\d]+[_-])*KEY|[a-z][A-Za-z\d]*Key`;
const VALUE = String.raw`"[^"\r\n]*"|'[^'\r\n]*'`;
const TYPE_WORDS = /^(?:string|number|boolean|bigint|object|symbol|any|unknown|never|void|null|undefined|true|false|none|str|int|bool|bytes|optional|required|redacted|\[redacted\])$/i;
const unquote = (value: string) => value.replace(/^(["'])([\s\S]*)\1$/, "$2");
/** A KEY-named value must look like a key, so `sortKey = a.id` or `queryKey: "users"` stay. */
const keyShaped = (value: string) => { const v = unquote(value); return v.length >= 8 && /\d/.test(v) && /[A-Za-z]/.test(v) && !/\s/.test(v); };
/** A `name: value` pair is a credential unless the value is a type, a reference or code. */
const literalValue = (value: string) => { const v = unquote(value).trim(); return v.length > 0 && !TYPE_WORDS.test(v) && !/^[[{(<$]/.test(v) && !v.includes("("); };
/** Environment variables that never hold credentials (unless their name says so, see SECRET_NAME). */
const PLAIN_ENV = /^(?:PATH|MANPATH|INFOPATH|HOME|USER|LOGNAME|SHELL|TERM|COLORTERM|LANG|LANGUAGE|TZ|EDITOR|VISUAL|PAGER|PWD|OLDPWD|DISPLAY|HOSTNAME|TMPDIR|CI|DEBUG|NODE_ENV|NODE_OPTIONS|RUST_LOG|RUST_BACKTRACE|CC|CXX|CFLAGS|CXXFLAGS|LDFLAGS|LC_\w+|XDG_\w+|\w+_(?:PATH|HOME|DIR|ENV|LEVEL|MODE|VERSION|PORT|HOST))$/;

/** Longest piece of a line a user pattern is run on. */
export const USER_LINE_MAX = 10_000;
/** Longest user pattern source accepted. */
export const PATTERN_MAX = 500;

const NL_PREFIX = String.raw`(?:wi-?fi|wlan|door|access|security|gate|alarm|entry|garage|verification|auth(?:entication)?|login|2fa|mfa|otp|one[ _-]?time|recovery|backup|reset|unlock|bank|card)`;
const NL_NAME = String.raw`(?:(?:${NL_PREFIX}[ _-]*)?(?:pass(?:word|phrase|code)|pin|codes?|keys?)|otp|seed[ _-]?phrase|recovery[ _-]?phrase|ssn|social[ _-]security(?:[ _-]number)?|credit[ _-]card(?:[ _-]number)?|card[ _-]number|api[ _-]?key|secret|token)`;
// Group 1 is the name, group 2 the value: a quoted string or a run of non-space chars; trailing punctuation is trimmed by the caller.
// A bare "code"/"key" only counts after a prefix ("door code"), so "the code is 1234" stays untouched.
const NL_SECRET = new RegExp(String.raw`(?<![\w-])(${NL_NAME})\s*(?:\b(?:is|are)\b\s*:?|=|:)\s*("[^"\r\n]{1,200}"|'[^'\r\n]{1,200}'|[^\s"'\`]{1,200})`, "gi");
const NL_BARE = /^(?:codes?|keys?)$/i;
/** The value after "password is": quoted text counts; a bare word must look like a credential
 * (a digit, a symbol or inner capitals, 4+ chars) so "the password is required" stays. */
function nlValue(value: string): boolean {
  if (/^(["']).+\1$/.test(value)) return value.length > 2 && !TYPE_WORDS.test(unquote(value));
  if (value.length < 4 || /^[[{(<$]/.test(value) || value.includes("(") || TYPE_WORDS.test(value)) return false;
  return /\d/.test(value) || /[^A-Za-z\d]/.test(value) || /[A-Z]/.test(value.slice(1)) && /[a-z]/.test(value);
}
/** "backup codes: 1234-5678, 8765-4321": further tokens that carry a digit belong to the value. */
function extendCodes(text: string, end: number): number {
  for (;;) {
    const m = /^[,;]?[ \t]+(?:and[ \t]+)?([\w-]*\d[\w-]*)/.exec(text.slice(end, end + 80));
    if (!m) return end;
    end += m[0].length;
  }
}
/** "seed phrase: apple banana ...": the first word is already matched; five more lowercase words make a phrase.
 * A run of 12+ words is cut to the longest BIP-39 length (12/15/18/21/24) so prose after the phrase stays;
 * a shorter run only counts when it ends the clause (punctuation or end of line), not mid-sentence. */
function seedWords(text: string, from: number): number {
  const m = /^(?:[ \t]+[a-z]{3,10}){5,23}/.exec(text.slice(from, from + 400));
  if (!m) return from;
  const words = m[0].match(/[ \t]+[a-z]+/g)!;
  const total = words.length + 1;
  if (total >= 12) {
    const keep = [24, 21, 18, 15, 12].find(n => n <= total)! - 1;
    return from + words.slice(0, keep).join("").length;
  }
  return /^[ \t]*(?:[.,;:!?)\]}]|\r?\n|$)/.test(text.slice(from + m[0].length)) ? from + m[0].length : from;
}

// Postal addresses (Q61). Street words are capitalised and joined by single spaces, the number
// must not follow a path, URL, identifier, version or port character, and the street type is a
// whole word, so "4 Drive bays", "8 GB drive", "300 ms", "line 12 Dr" and "100 Main" stay.
const STREET_TYPE = String.raw`(?:Street|St|Avenue|Ave|Av|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Court|Ct|Place|Pl|Terrace|Ter|Crescent|Cres|Close|Square|Sq|Parkway|Pkwy|Highway|Hwy|Circle|Cir|Trail|Trl|Row|Mews|Gardens|Grove|Hill|Walk|Alley|Plaza|Path)`;
const NAME_WORD = String.raw`(?!(?:Hard|Solid|Flash|Thumb|External|Internal|Network|Optical|Disk|Tape|Virtual|Shared|Mapped|Removable|System|Boot|Backup|Test|Code|Data)\b)(?:[A-Z][a-zà-ÿ'’]+|\d{1,3}(?:st|nd|rd|th)|[NSEW]|[NS][EW])`;
const UNIT = String.raw`(?:,?[ ](?:Apt|Apartment|Suite|Ste|Unit|Flat|Floor|Fl|#)\.?[ ]?#?[A-Za-z\d-]{1,6}\b)`;
const POSTCODE = String.raw`(?:\d{5}(?:-\d{4})?|[A-Z]\d[A-Z][ ]?\d[A-Z]\d|[A-Z]{1,2}\d[A-Z\d]?[ ]\d[A-Z]{2})(?![\w-])`;
const CITY = String.raw`(?:[A-Z][a-zà-ÿ'’-]+(?:[ ][A-Z][a-zà-ÿ'’-]+){0,2})`;
/** ", Springfield, IL 62704", ", London SW1A 2AA", ", Toronto, ON M5V 2T6", ", 75002 Paris". */
const ADDRESS_TAIL = String.raw`(?:${UNIT}?(?:,[ ](?:[A-Z]{2}[ ]${POSTCODE}|${POSTCODE}(?:[ ]${CITY})?|${CITY}|[A-Z]{2}\b)|[ ]${POSTCODE}){0,4})`;
const NUM = String.raw`(?<![\w./:#@\-])\d{1,6}[A-Za-z]?(?:-\d{1,4})?`;
const ADDRESS_RES = [
  // US/CA/UK/AU: "221B Baker Street", "1600 Pennsylvania Ave NW, Washington, DC 20500".
  new RegExp(String.raw`${NUM}[ ](?:${NAME_WORD}[ ]){1,4}${STREET_TYPE}\b\.?(?:[ ](?:NW|NE|SW|SE|N|S|E|W)\b)?${ADDRESS_TAIL}`, "g"),
  // German: "Hauptstraße 5", "Berliner Str. 12a, 10115 Berlin".
  new RegExp(String.raw`(?<![\w./-])(?:[A-ZÄÖÜ][a-zäöüß]+(?:straße|strasse|str\.|weg|platz|allee|gasse|ring|damm)|[A-ZÄÖÜ][a-zäöüß]+[ ](?:Straße|Strasse|Str\.|Weg|Platz|Allee|Gasse))[ ]\d{1,4}[a-z]?(?![\w.:/-])${ADDRESS_TAIL}`, "g"),
  // French: "12 rue de la Paix, 75002 Paris"; Spanish/Italian: "Calle de Alcalá 45".
  new RegExp(String.raw`${NUM},?[ ](?:rue|avenue|boulevard|bd|place|chemin|allée|impasse|quai|cours|via|viale|piazza)(?:[ ](?:(?:de|du|des|la|le|les|del|della|di)[ ]|l'|d')*[A-ZÀ-Ý][\wà-ÿ'’-]+){1,4}${ADDRESS_TAIL}`, "g"),
  new RegExp(String.raw`(?<![\w./-])(?:Calle|Avenida|Paseo|Plaza|Carrer|Rua|Via|Piazza)(?:[ ](?:(?:de|del|la|las|los|da|do|di|della)[ ])*[A-ZÀ-Ý][\wà-ÿ'’-]+){1,4},?[ ](?:n[º°o]\.?[ ]?)?\d{1,4}(?![\w.:/-])${ADDRESS_TAIL}`, "g"),
];
/** "my address is …", "I live at …", "ship to …": the rest of the sentence, when it has a number. */
const ADDRESS_LEAD = /\b(?:my\s+(?:home\s+|postal\s+|mailing\s+|street\s+|shipping\s+|billing\s+)?address\s+is|I\s+live\s+at|(?:please\s+)?(?:ship|send|deliver|mail)\s+(?:it\s+|them\s+|this\s+)?to)\s*:?[ \t]+([^\n]{4,200}?)(?=(?<!\b(?:St|Ave|Av|Rd|Dr|Blvd|Ln|Ct|Pl|Apt|Ste|Str|No|Sq))[.!?](?:\s|$)|\n|$)/gi;

/** Card number prefixes and lengths (Visa, Mastercard, Amex, Discover, JCB, Diners), then Luhn. */
function cardNumber(digits: string): boolean {
  const n = digits.length;
  const lengths = /^4/.test(digits) ? [13, 16, 19]
    : /^(?:5[1-5]|2(?:2[2-9]|[3-6]\d|7[01]|720))/.test(digits) ? [16]
    : /^3[47]/.test(digits) ? [15]
    : /^(?:6011|65|64[4-9])/.test(digits) ? [16, 19]
    : /^35(?:2[89]|[3-8])/.test(digits) ? [16, 19]
    : /^3[068]/.test(digits) ? [14]
    : [];
  if (!lengths.includes(n)) return false;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    let d = Number(digits[n - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Why a user regex is refused, or null when it passes. A cheap static check, no dependency:
 * nested unbounded quantifiers (`(a+)+`), unbounded groups of overlapping alternatives
 * (`(a|a)*`, `(.|x)+`), backreferences and lookbehind. */
export function unsafePattern(source: string): string | null {
  if (source.length > PATTERN_MAX) return `Longer than ${PATTERN_MAX} characters.`;
  if (/\\[1-9]|\\k</.test(source.replace(/\\\\/g, ""))) return "Backreferences are not allowed; they can make matching very slow.";
  if (/\(\?<[=!]/.test(source.replace(/\\./g, ""))) return "Lookbehind is not allowed.";
  interface Group { quantified: boolean; branches: string[]; atoms: string[]; first: boolean }
  const stack: Group[] = [{ quantified: false, branches: [], atoms: [], first: true }];
  const unbounded = (at: number): { open: boolean; end: number } | null => {
    const c = source[at];
    let end = at, open = false;
    if (c === "*" || c === "+") { open = true; end = at + 1; }
    else if (c === "?") end = at + 1;
    else if (c === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(at));
      if (!m) return null;
      end = at + m[0].length;
      open = m[2] !== undefined && (m[3] === "" || Number(m[3]) > 100);
    } else return null;
    if (source[end] === "?" || source[end] === "+") end++;
    return { open, end };
  };
  for (let i = 0; i < source.length;) {
    const c = source[i];
    const top = stack[stack.length - 1];
    let atom: string | null = null;
    if (c === "\\") { atom = source.slice(i, i + 2); i += 2; }
    else if (c === "[") {
      let j = i + 1;
      if (source[j] === "^") j++;
      if (source[j] === "]") j++;
      while (j < source.length && source[j] !== "]") j += source[j] === "\\" ? 2 : 1;
      atom = source.slice(i, j + 1); i = j + 1;
    } else if (c === "(") {
      stack.push({ quantified: false, branches: [], atoms: [], first: true });
      i++;
      if (source[i] === "?") { i++; if (source[i] === ":" || source[i] === "=" || source[i] === "!") i++; else if (source[i] === "<") { while (i < source.length && source[i] !== ">") i++; i++; } }
      continue;
    } else if (c === ")") {
      const group = stack.pop()!;
      if (!stack.length) return "Unbalanced parenthesis.";
      const q = unbounded(i + 1);
      const parent = stack[stack.length - 1];
      group.branches.push(group.atoms[0] ?? "");
      if (q?.open) {
        if (group.quantified) return "Nested repetition such as (a+)+ can make matching very slow; rewrite it without a repeated group inside a repeated group.";
        if (group.branches.length > 1 && overlapping(group.branches)) return "A repeated alternation whose branches overlap, such as (a|a)* or (.|x)+, can make matching very slow.";
      }
      if (group.quantified || q?.open) parent.quantified = true;
      i = q ? q.end : i + 1;
      parent.first = false;
      continue;
    } else if (c === "|") { top.branches.push(top.atoms[0] ?? ""); top.atoms = []; top.first = true; i++; continue; }
    else { atom = c; i++; }
    if (top.first) { top.atoms.push(atom); top.first = false; }
    const q = unbounded(i);
    if (q) { if (q.open) top.quantified = true; i = q.end; }
  }
  return stack.length === 1 ? null : "Unbalanced parenthesis.";
}
/** True when two alternatives may start with the same character: equal first atoms, or a wildcard or class. */
function overlapping(firsts: string[]): boolean {
  const wild = (a: string) => a === "." || a.startsWith("[") || /^\\[wWdDsSbB]/.test(a) || a === "";
  for (let i = 0; i < firsts.length; i++) for (let j = i + 1; j < firsts.length; j++) {
    if (firsts[i] === firsts[j] || wild(firsts[i]) || wild(firsts[j])) return true;
  }
  return false;
}

/** Counts disjoint replaced spans, including adjacent matches separately. */
export function redact(text: string, options: RedactionOptions = {}): RedactionResult {
  const spans: Array<[number, number]> = [];
  const collect = (regex: RegExp, group = 0, accept: (value: string) => boolean = () => true) => {
    const re = new RegExp(regex.source, regex.flags.replace(/[gy]/g, "") + "g");
    for (const m of text.matchAll(re)) {
      const value = m[group];
      if (!value || !accept(value)) continue;
      const start = m.index! + (group ? m[0].lastIndexOf(value) : 0);
      spans.push([start, start + value.length]);
    }
  };
  /** User patterns see one line at a time, in pieces of at most USER_LINE_MAX chars, so even a
   * pattern the static check missed has bounded input. */
  const collectBounded = (regex: RegExp) => {
    const re = new RegExp(regex.source, regex.flags.replace(/[gy]/g, "") + "g");
    let offset = 0;
    for (const line of text.split("\n")) {
      for (let from = 0; from < line.length || (from === 0 && line.length === 0); from += USER_LINE_MAX) {
        const piece = line.slice(from, from + USER_LINE_MAX);
        for (const m of piece.matchAll(re)) {
          if (!m[0]) continue;
          const start = offset + from + m.index!;
          spans.push([start, start + m[0].length]);
        }
        if (line.length === 0) break;
      }
      offset += line.length + 1;
    }
  };
  collect(/-----BEGIN ([A-Z\d ]+)-----[\s\S]*?-----END \1-----/g);
  collect(/\beyJ[A-Za-z\d_-]+\.[A-Za-z\d_-]+\.[A-Za-z\d_-]+\b/g);
  collect(/\b[a-z][a-z\d+.-]*:\/\/([^\s/@]+(?::[^\s/@]*)?@)/gi, 1);
  collect(/\bAuthorization\s*:\s*([^\r\n]+)/gi, 1);
  collect(/\bBearer\s+([A-Za-z\d._~+\/-]+=*)/gi, 1);
  // NAME=value: secret names always; KEY names when the value is key-shaped.
  collect(new RegExp(String.raw`(?<![\w-])(?:export\s+)?(?:${SECRET_NAME})\s*=\s*(${VALUE}|[^\s;|&]+)`, "gi"), 1);
  collect(new RegExp(String.raw`(?<![\w-])(?:export\s+)?(?:${KEY_NAME})\s*=\s*(${VALUE}|[^\s;|&]+)`, "gi"), 1, keyShaped);
  // `export NAME=value` in commands: every value, except well-known non-secret variables.
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w-])export\s+([A-Za-z_]\w*)=(${VALUE}|[^\s;|&]+)`, "g"))) {
    if (!PLAIN_ENV.test(m[1])) spans.push([m.index! + m[0].length - m[2].length, m.index! + m[0].length]);
  }
  // name: value, YAML and JSON ("apiKey": "...", password: ...).
  collect(new RegExp(String.raw`(?<![\w-])["']?(?:${SECRET_NAME})["']?\s*:\s*(${VALUE}|[^\s,;}\]]+)`, "gi"), 1, literalValue);
  collect(new RegExp(String.raw`(?<![\w-])["']?(?:${KEY_NAME})["']?\s*:\s*(${VALUE}|[^\s,;}\]]+)`, "gi"), 1, v => literalValue(v) && keyShaped(v));
  // High-entropy tokens, word by word. Path-shaped words (paths, URLs, git refs, file names) are
  // checked one segment at a time, and identifier-like segments are never secrets.
  for (const word of text.matchAll(/\S{24,}/g)) {
    const path = pathLike(word[0]);
    const re = path ? /[A-Za-z\d_+-]{24,}={0,2}/g : /[A-Za-z\d_+\/-]{24,}={0,2}/g;
    for (const m of word[0].matchAll(re)) {
      const at = word.index! + m.index!;
      if (path && pathSegment(m[0])) continue;
      if (tokenLike(m[0], text.slice(Math.max(0, at - 48), at))) spans.push([at, at + m[0].length]);
    }
  }
  for (const value of options.deny ?? []) {
    if (!value || value === REDACTED) continue;
    let start = 0;
    while ((start = text.indexOf(value, start)) !== -1) {
      spans.push([start, start + value.length]);
      start += value.length;
    }
  }
  // Natural-language secrets: "my password is Hunter2x", "api key: ...", "the token = ...".
  for (const m of text.matchAll(NL_SECRET)) {
    if (NL_BARE.test(m[1])) continue;
    const raw = m[2];
    const value = raw.replace(/[.,;:!?)\]}]+$/, "");
    const start = m.index! + m[0].length - raw.length;
    let end = start + value.length;
    const quoted = /^["']/.test(value);
    if (/^(?:seed|recovery[ _-]?phrase)/i.test(m[1])) {
      // A seed phrase is a run of words: one bare word after "is" is no phrase.
      if (quoted ? unquote(value).trim().split(/\s+/).length < 3 : (end = seedWords(text, end)) === start + value.length) continue;
    } else {
      if (!nlValue(value)) continue;
      if (/codes$/i.test(m[1])) end = extendCodes(text, end);
    }
    spans.push([start, end]);
  }
  // Street addresses and "my address is ..." lead-ins.
  for (const re of ADDRESS_RES) collect(re);
  // A lead-in value must read like an address: a house number before a word, and a comma, a
  // street type or a postcode, so "ship to prod in 2 days" or "send it to 3 people" stay.
  collect(ADDRESS_LEAD, 1, v => /(?<![\w.:])\d{1,6}[A-Za-z]?,?\s+\p{L}|\p{L}\s+\d{1,5}\b/u.test(v)
    && (/,/.test(v) || new RegExp(String.raw`\b${STREET_TYPE}\b|${POSTCODE}|\b(?:rue|calle|stra(?:ß|ss)e|str\.)`, "i").test(v))
    && !/[\/\\=<>{}\[\]`|]|:\d|https?:/.test(v));
  // US social security numbers.
  collect(/(?<![\d-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\d-])/g);
  // Payment card numbers: known brand prefix, plausible length, Luhn-valid; single spaces or dashes between digits.
  collect(/(?<![\d.-])\d(?:[ -]?\d){12,18}(?![\d-])/g, 0, v => cardNumber(v.replace(/[ -]/g, "")));
  for (const pattern of options.patterns ?? []) {
    // A pattern saved before the safety check existed is skipped rather than risk a stalled capture.
    if (unsafePattern(pattern.source) === null) collectBounded(pattern);
  }
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span[0] < last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([...span]);
  }
  let result = "", offset = 0;
  for (const [start, end] of merged) {
    result += text.slice(offset, start) + REDACTED;
    offset = end;
  }
  return { text: result + text.slice(offset), count: merged.length };
}

/** Parse values without expanding shell expressions or executing dotenv. */
export function dotenvSecretValues(source: string): string[] {
  return source.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*(?:export\s+)?[\w]+\s*=\s*(.*)$/);
    if (!match) return [];
    const value = match[1].trim();
    const quoted = value.match(/^(["'])(.*?)\1(?:\s*#.*)?$/);
    return [quoted ? quoted[2] : value.replace(/\s+#.*$/, "").trim()].filter(Boolean);
  });
}
