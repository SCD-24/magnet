const DROPPED = new Set(['script', 'style', 'noscript', 'svg', 'template']);
const BLOCK = new Set(
  (
    'p|div|br|hr|h1|h2|h3|h4|h5|h6|li|ul|ol|dl|dt|dd|tr|table|section|article|header|footer|nav|main|' +
    'aside|pre|blockquote|form|figure|figcaption|details|summary|address'
  ).split('|'),
);
const HREF = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const HREF_SCAN_CHARS = 16_384;
const COMMENT_OPEN = '<!--';
const COMMENT_CLOSE = '-->';
const CLOSING_PREFIX = 2;
const OPENING_PREFIX = 1;
const DECIMAL = 10;
const HEX = 16;
const CODE_LOWER_A = 97;
const CODE_LOWER_Z = 122;
const CODE_DIGIT_0 = 48;
const CODE_DIGIT_9 = 57;
const CODE_DASH = 45;
const CODE_COLON = 58;

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
};

function codePoint(n: number, raw: string): string {
  try {
    return String.fromCodePoint(n);
  } catch {
    return raw;
  }
}

// Intentional: like a browser, a literal `&copy;` in a URL attribute is decoded to `©`.
/** Decode numeric and named HTML entities in a string. */
export function decodeEntities(s: string): string {
  return s.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi,
    (raw: string, dec?: string, hex?: string, name?: string) => {
      if (dec !== undefined) return codePoint(Number.parseInt(dec, DECIMAL), raw);
      if (hex !== undefined) return codePoint(Number.parseInt(hex, HEX), raw);
      return NAMED[(name ?? '').toLowerCase()] ?? raw;
    },
  );
}

function collapseInline(s: string): string {
  return s.replace(/[ \t\r\f\v\u00a0]+/g, ' ').trim();
}

/** Lower-case ASCII letters only, so indexes into the result match the source. */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

function isNameChar(code: number): boolean {
  return (
    (code >= CODE_LOWER_A && code <= CODE_LOWER_Z) ||
    (code >= CODE_DIGIT_0 && code <= CODE_DIGIT_9) ||
    code === CODE_DASH ||
    code === CODE_COLON
  );
}

function isTagStart(c: string): boolean {
  return /^[a-zA-Z/!?]$/.test(c);
}

function resolveHref(href: string, base: string): string | undefined {
  try {
    const u = new URL(decodeEntities(href.trim()), base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

function anchorUrl(attrs: string, base: string): string | undefined {
  const m = HREF.exec(attrs.slice(0, HREF_SCAN_CHARS));
  return m === null ? undefined : resolveHref(m.slice(1).find((x) => x !== undefined) ?? '', base);
}

function renderAnchor(text: string, url: string | undefined): string {
  if (url === undefined) return text;
  return text === '' ? url : `${text} (${url})`;
}

/**
 * Single-pass HTML tokenizer. Every scan moves forward and each "not found" search result is
 * remembered, so work is linear in the input size even for adversarial markup.
 */
class Converter {
  private readonly low: string;
  private readonly out: string[] = [];
  private readonly missing = new Set<string>();
  private title = '';
  private titleDone = false;
  private titleStart: number | undefined;
  private link: { start: number; url: string | undefined } | undefined;
  private noGt = false;

  constructor(
    private readonly src: string,
    private readonly base: string,
  ) {
    this.low = asciiLower(src);
  }

  /** Index of the next `</name` closer at or after `from`, or -1. */
  private findClose(name: string, from: number): number {
    if (this.missing.has(name)) return -1;
    const needle = `</${name}`;
    let idx = this.low.indexOf(needle, from);
    while (idx !== -1 && isNameChar(this.low.charCodeAt(idx + needle.length))) {
      idx = this.low.indexOf(needle, idx + 1);
    }
    if (idx === -1) this.missing.add(name);
    return idx;
  }

  /** Index just past the `>` ending the tag that contains `from`, or the input length. */
  private pastGt(from: number): number {
    const gt = this.src.indexOf('>', from);
    return gt === -1 ? this.src.length : gt + 1;
  }

  /**
   * Handle one tag spanning `lt..gt`.
   * @returns the index to continue scanning from.
   */
  private tag(lt: number, gt: number): number {
    const closing = this.src[lt + 1] === '/';
    const nameStart = lt + (closing ? CLOSING_PREFIX : OPENING_PREFIX);
    let nameEnd = nameStart;
    while (nameEnd < gt && isNameChar(this.low.charCodeAt(nameEnd))) nameEnd += 1;
    const name = this.low.slice(nameStart, nameEnd);
    const selfClosed = this.src[gt - 1] === '/';
    if (name === 'a' && !selfClosed) this.anchorTag(closing, nameEnd, gt);
    else if (name === 'title' && !selfClosed) this.titleTag(closing);
    else if (DROPPED.has(name) && !closing && !selfClosed) return this.dropElement(name, gt);
    else if (BLOCK.has(name)) {
      this.out.push(this.link !== undefined || this.titleStart !== undefined ? ' ' : '\n');
    }
    return gt + 1;
  }

  private anchorTag(closing: boolean, nameEnd: number, gt: number): void {
    if (this.titleStart !== undefined) return;
    this.finishLink();
    if (closing) return;
    this.link = { start: this.out.length, url: anchorUrl(this.src.slice(nameEnd, gt), this.base) };
  }

  private finishLink(): void {
    const { link } = this;
    if (link === undefined) return;
    this.link = undefined;
    const text = collapseInline(this.out.slice(link.start).join(''));
    this.out.length = link.start;
    this.out.push(renderAnchor(text, link.url));
  }

  private titleTag(closing: boolean): void {
    if (closing) {
      if (this.titleStart === undefined) return;
      this.title = collapseInline(this.out.slice(this.titleStart).join('').replace(/\s+/g, ' '));
      this.out.length = this.titleStart;
      this.titleStart = undefined;
      this.titleDone = true;
    } else if (!this.titleDone && this.titleStart === undefined) {
      this.titleStart = this.out.length;
    }
  }

  /**
   * Skip a dropped element and its content.
   * @returns the index after the element.
   */
  private dropElement(name: string, gt: number): number {
    const close = this.findClose(name, gt + 1);
    return close === -1 ? this.src.length : this.pastGt(close);
  }

  /** Index of the `>` closing the tag that starts at `lt`, or -1 when `<` is plain text. */
  private tagEnd(lt: number): number {
    if (this.noGt || !isTagStart(this.src[lt + 1] ?? '')) return -1;
    const gt = this.src.indexOf('>', lt);
    if (gt === -1) this.noGt = true;
    return gt;
  }

  run(): { title: string; body: string } {
    const { src } = this;
    const n = src.length;
    let i = 0;
    while (i < n) {
      const lt = src.indexOf('<', i);
      this.out.push(decodeEntities(src.slice(i, lt === -1 ? n : lt)));
      if (lt === -1) break;
      if (src.startsWith(COMMENT_OPEN, lt)) {
        const end = src.indexOf(COMMENT_CLOSE, lt + COMMENT_OPEN.length);
        i = end === -1 ? n : end + COMMENT_CLOSE.length;
        continue;
      }
      const gt = this.tagEnd(lt);
      if (gt === -1) this.out.push('<');
      i = gt === -1 ? lt + 1 : this.tag(lt, gt);
    }
    this.finishLink();
    return { title: this.title, body: this.out.join('') };
  }
}

/**
 * Convert HTML to plain text: script/style/noscript/svg/template and comments dropped, links as
 * `text (url)`, block elements as newlines, whitespace collapsed. Runs in linear time.
 * @param html - decoded HTML source.
 * @param baseUrl - URL used to resolve relative links.
 * @returns the page title (empty when absent) and the text.
 */
export function htmlToText(html: string, baseUrl: string): { title: string; text: string } {
  const { title, body } = new Converter(html, baseUrl).run();
  const text = body
    .split('\n')
    .map(collapseInline)
    .filter((l) => l !== '')
    .join('\n');
  return { title, text };
}
