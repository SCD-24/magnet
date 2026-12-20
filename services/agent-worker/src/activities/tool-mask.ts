export const MASK = '***';
export const ELLIPSIS = '…';
export const MASK_INPUT_MAX_CHARS = 8192;

const URL_USERINFO = /:\/\/[^\s/?#"'`]*@/g;
const URL_ODD_PASSWORD = /:\/\/[^\s/?#@:]{0,256}:(?!\d*\/|\d+["'`])[^\s@]{0,256}@/g;

const HEADER_LEAD = String.raw`(?:[\s=$"']|\\\r?\n|\\["'])*`;
const SECRET_HEADER = String.raw`(?<![\w-])(?:--header|-[A-Za-z]{0,8}H)${HEADER_LEAD}(?=[\w.-]{0,64}?(?:token|key|secret|auth|cookie|password))[\w.-]{1,128}\s*:`;
const AUTHORIZATION = String.raw`Authorization(?:\\?["'])?\s*[:=]`;
const URL_WITH_USERINFO = String.raw`:\/\/(?=[^\s/?#"'\x60]*@|[^\s/?#@:]{0,256}:(?!\d*\/|\d+["'\x60])[^\s@]{0,256}@)`;
const SECRET_QUERY = String.raw`[?&](?=[^=&#?\s"']{0,128}?(?:token|key|secret|sig|pass|auth))[^=&#?\s"']+=`;
const SECRET_FLAG = String.raw`(?<![\w-])--(?=[\w-]{0,64}?(?:password|passwd|token|secret|api[-_]?key|access[-_]?key|auth(?!or(?!i))))[\w-]+(?:=|(?:\s|\\\r?\n)+(?!--))`;
const ATTACHED_P = String.raw`(?<![\w-])-p(?=[^\s;|&<>)])`;
const USER = String.raw`(?<![\w-])(?:-u\s*|--(?:proxy-)?user(?:=|\s+))(?=["']?[^\s"':]{0,256}:)`;
const ASSIGNMENT = String.raw`(?<!\w|--)(?=\w{0,128}?(?:TOKEN|KEY|SECRET|PASS|AUTH))\w+(?:\[[^\]\s]{0,64}\])?\+?=`;
const OPAQUE_TOKEN = String.raw`(?<![A-Za-z0-9])(?=(?:gh[opusr]_|github_pat_)\w|sk-[\w-]{8}|xox[abposr]-[A-Za-z0-9-]|AKIA[0-9A-Z]{12}|eyJ[\w-]{6}|[sr]k_live_[A-Za-z0-9]{8}|glpat-[\w-]{16}|hf_[A-Za-z0-9]{30}|npm_[A-Za-z0-9]{30}|hvs\.[\w-]{20}|xapp-[\w-]{8})`;
const COMMAND_SECRET_FLAG = String.raw`(?<![\w-])(?:(?:sshpass[^;|&\n]{0,256}?\s-p|docker\s+login[^;|&\n]{0,256}?\s-p)\s+|redis-cli[^;|&\n]{0,256}?\s(?:--pass(?:=|\s+)|-a(?:\s+|(?=[^\s;|&<>)])))|openssl\s+(?:enc|aes|aria|bf|camellia|cast|chacha|des|idea|rc|seed|sm4)[^;|&\n]{0,256}?\s-[kK](?:\s+|(?=[^\s;|&<>)]))|openssl\s+(?:dgst|mac)[^;|&\n]{0,256}?\s(?:-hmac(?:\s+|(?=[^\s;|&<>)]))|-macopt\s+["']?(?:hex)?key:)|openssl\s+cms[^;|&\n]{0,256}?\s-secretkey\s+)`;
const SECRET_BODY_KEY = String.raw`\\?["'][\w-]{0,64}?(?:password|passwd|secret|token|api[-_]?key|access[-_]?key)\\?["']\s*:`;
const COOKIE_FLAG = String.raw`(?<![\w-])(?:-[A-Za-z]{0,8}b|--cookie)(?:=|\s+)(?=["']?[^\s"']*=)`;
const BARE_HEADER = String.raw`(?<![\w-])X-[\w-]{0,64}?(?:key|token|secret|auth)[\w-]{0,32}:`;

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

function firstSecretStart(text: string): number {
  return SECRET_STARTS.reduce((first, rule) => {
    const match = rule.exec(text);
    if (match === null) return first;
    const start = match.index + match[0].length;
    return first === -1 ? start : Math.min(first, start);
  }, -1);
}

function boundInput(text: string): { head: string; cut: boolean } {
  if (text.length <= MASK_INPUT_MAX_CHARS) return { head: text, cut: false };
  let end = MASK_INPUT_MAX_CHARS;
  while (end > 0 && !/\s/.test(text.charAt(end - 1))) end -= 1;
  return { head: text.slice(0, end), cut: true };
}

export function maskUrlUserinfo(text: string): string {
  const { head, cut } = boundInput(text);
  const masked = head.replace(URL_USERINFO, `://${MASK}@`).replace(URL_ODD_PASSWORD, `://${MASK}@`);
  return `${masked}${cut ? ELLIPSIS : ''}`;
}

export function maskSecrets(text: string): string {
  const { head, cut } = boundInput(text);
  const start = firstSecretStart(head);
  if (start !== -1) return `${head.slice(0, start)}${MASK}`;
  return `${head}${cut ? ELLIPSIS : ''}`;
}
