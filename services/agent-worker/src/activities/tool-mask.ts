/**
 * Best-effort secret masking for the display string of a tool target. Pure text rules over a
 * bounded prefix of the input. A command is shown only up to where its first secret starts, so no
 * rule has to find where a secret ends inside shell quoting.
 */

/** Text that replaces a secret value. */
export const MASK = '***';
/** Mark that text was cut. */
export const ELLIPSIS = '…';
/** Most characters of an input the masking rules process. */
export const MASK_INPUT_MAX_CHARS = 8192;

/** Userinfo of a URL. */
const URL_USERINFO = /:\/\/[^\s/?#"'`]*@/g;
/**
 * URL userinfo whose password holds a slash or quote; a numeric port followed by a path or a
 * closing quote is not one.
 */
const URL_ODD_PASSWORD = /:\/\/[^\s/?#@:]{0,256}:(?!\d*\/|\d+["'`])[^\s@]{0,256}@/g;

/** Quotes, `$`, `=`, white space and line continuations between a header flag and its name. */
const HEADER_LEAD = String.raw`(?:[\s=$"']|\\\r?\n|\\["'])*`;
/** A secret header name after a -H or --header flag (also bundled, -sH), up to its colon. */
const SECRET_HEADER = String.raw`(?<![\w-])(?:--header|-[A-Za-z]{0,8}H)${HEADER_LEAD}(?=[\w.-]{0,64}?(?:token|key|secret|auth|cookie|password))[\w.-]{1,128}\s*:`;
/** An Authorization or Proxy-Authorization name, with or without a -H flag, and its separator. */
const AUTHORIZATION = String.raw`Authorization(?:\\?["'])?\s*[:=]`;
/** The scheme of a URL whose userinfo follows. */
const URL_WITH_USERINFO = String.raw`:\/\/(?=[^\s/?#"'\x60]*@|[^\s/?#@:]{0,256}:(?!\d*\/|\d+["'\x60])[^\s@]{0,256}@)`;
/** A URL query key naming a secret, up to its `=`. */
const SECRET_QUERY = String.raw`[?&](?=[^=&#?\s"']{0,128}?(?:token|key|secret|sig|pass|auth))[^=&#?\s"']+=`;
/** A long flag naming a secret, up to its `=` or the white space before its value. */
const SECRET_FLAG = String.raw`(?<![\w-])--(?=[\w-]{0,64}?(?:password|passwd|token|secret|api[-_]?key|access[-_]?key|auth(?!or(?!i))))[\w-]+(?:=|(?:\s|\\\r?\n)+(?!--))`;
/** An attached `-pVALUE`; a `-p` followed by a space or shell operator is left alone. */
const ATTACHED_P = String.raw`(?<![\w-])-p(?=[^\s;|&<>)])`;
/** curl-style `-u user:password` or `--user=user:password`. */
const USER = String.raw`(?<![\w-])(?:-u\s*|--(?:proxy-)?user(?:=|\s+))(?=["']?[^\s"':]{0,256}:)`;
/** `NAME=value` or `NAME[0]=value` where NAME names a secret. */
const ASSIGNMENT = String.raw`(?<!\w|--)(?=\w{0,128}?(?:TOKEN|KEY|SECRET|PASS|AUTH))\w+(?:\[[^\]\s]{0,64}\])?\+?=`;
/** Well-known opaque tokens, recognised by prefix at the start of a word. */
const OPAQUE_TOKEN = String.raw`(?<![A-Za-z0-9])(?=(?:gh[opusr]_|github_pat_)\w|sk-[\w-]{8}|xox[abposr]-[A-Za-z0-9-]|AKIA[0-9A-Z]{12}|eyJ[\w-]{6}|[sr]k_live_[A-Za-z0-9]{8}|glpat-[\w-]{16}|hf_[A-Za-z0-9]{30}|npm_[A-Za-z0-9]{30}|hvs\.[\w-]{20}|xapp-[\w-]{8})`;
/**
 * A short flag that carries a secret, for the commands that use it so: sshpass -p, docker login
 * -p, redis-cli -a and --pass, openssl enc -k and -K (also the `openssl aes-256-cbc` cipher
 * shorthand), openssl dgst -hmac and `-macopt key:` or `hexkey:` (dgst and mac), openssl cms
 * -secretkey (`-pwri_password` is already caught by the attached `-p` rule). Other commands use these flags for ports and the like, so each
 * flag is tied to its command. The value is the next word; `-a`, `-k` and `-K` may also carry it
 * attached (`-aVALUE`). The match ends where the value starts, and the rest of the command is masked with
 * it.
 */
const COMMAND_SECRET_FLAG = String.raw`(?<![\w-])(?:(?:sshpass[^;|&\n]{0,256}?\s-p|docker\s+login[^;|&\n]{0,256}?\s-p)\s+|redis-cli[^;|&\n]{0,256}?\s(?:--pass(?:=|\s+)|-a(?:\s+|(?=[^\s;|&<>)])))|openssl\s+(?:enc|aes|aria|bf|camellia|cast|chacha|des|idea|rc|seed|sm4)[^;|&\n]{0,256}?\s-[kK](?:\s+|(?=[^\s;|&<>)]))|openssl\s+(?:dgst|mac)[^;|&\n]{0,256}?\s(?:-hmac(?:\s+|(?=[^\s;|&<>)]))|-macopt\s+["']?(?:hex)?key:)|openssl\s+cms[^;|&\n]{0,256}?\s-secretkey\s+)`;
/** A quoted key naming a secret in a JSON or dictionary body, up to its colon. */
const SECRET_BODY_KEY = String.raw`\\?["'][\w-]{0,64}?(?:password|passwd|secret|token|api[-_]?key|access[-_]?key)\\?["']\s*:`;
/** A curl cookie flag whose value is a `name=value` pair, up to the value. */
const COOKIE_FLAG = String.raw`(?<![\w-])(?:-[A-Za-z]{0,8}b|--cookie)(?:=|\s+)(?=["']?[^\s"']*=)`;
/** An HTTPie-style secret header item, `X-Api-Key:value`, up to its colon. */
const BARE_HEADER = String.raw`(?<![\w-])X-[\w-]{0,64}?(?:key|token|secret|auth)[\w-]{0,32}:`;

/** Rules whose match ends where a secret starts. */
const SECRET_STARTS: readonly RegExp[] = [
  new RegExp(SECRET_HEADER, 'i'),
  new RegExp(AUTHORIZATION, 'i'),
  new RegExp(URL_WITH_USERINFO),
  new RegExp(SECRET_QUERY, 'i'),
  new RegExp(SECRET_FLAG, 'i'),
  new RegExp(ATTACHED_P),
  new RegExp(USER),
  new RegExp(ASSIGNMENT, 'i'),
  new RegExp(OPAQUE_TOKEN),
  new RegExp(COMMAND_SECRET_FLAG),
  new RegExp(SECRET_BODY_KEY, 'i'),
  new RegExp(COOKIE_FLAG),
  new RegExp(BARE_HEADER, 'i'),
];

/** Index where the first secret of a text starts, or -1 when it has none. */
function firstSecretStart(text: string): number {
  return SECRET_STARTS.reduce((first, rule) => {
    const match = rule.exec(text);
    if (match === null) return first;
    const start = match.index + match[0].length;
    return first === -1 ? start : Math.min(first, start);
  }, -1);
}

/**
 * The prefix of an input the rules process. When cut, the trailing unbroken run is dropped too,
 * so a secret split by the cut is never left half visible.
 */
function boundInput(text: string): { head: string; cut: boolean } {
  if (text.length <= MASK_INPUT_MAX_CHARS) return { head: text, cut: false };
  let end = MASK_INPUT_MAX_CHARS;
  while (end > 0 && !/\s/.test(text.charAt(end - 1))) end -= 1;
  return { head: text.slice(0, end), cut: true };
}

/**
 * Mask only the userinfo of URLs in a text.
 * @param text - any text; only its first MASK_INPUT_MAX_CHARS are kept.
 * @returns the masked text, ending in an ellipsis when the input was cut.
 */
export function maskUrlUserinfo(text: string): string {
  const { head, cut } = boundInput(text);
  const masked = head.replace(URL_USERINFO, `://${MASK}@`).replace(URL_ODD_PASSWORD, `://${MASK}@`);
  return `${masked}${cut ? ELLIPSIS : ''}`;
}

/**
 * Mask the secrets of a shell command: secret headers, URL userinfo and query values, secret
 * flags and assignments, and well-known tokens. Everything from the start of the first secret on
 * is replaced by the mask, so the rest of the command is never shown. Best effort; it errs on the
 * side of masking. Mask first and truncate afterwards.
 * @param text - the command; only its first MASK_INPUT_MAX_CHARS are kept.
 * @returns the masked text, ending in an ellipsis when the input was cut and holds no secret.
 */
export function maskSecrets(text: string): string {
  const { head, cut } = boundInput(text);
  const start = firstSecretStart(head);
  if (start !== -1) return `${head.slice(0, start)}${MASK}`;
  return `${head}${cut ? ELLIPSIS : ''}`;
}
