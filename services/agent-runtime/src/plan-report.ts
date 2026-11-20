import { cleanHead } from './plan-run-text.js';

/** One test case read out of a report. */
export interface TestTime {
  name: string;
  durationMs: number;
  outcome: 'passed' | 'failed' | 'skipped';
}

const MAX_RESULTS = 2000;
const MAX_NAME_LENGTH = 300;
const MAX_DURATION_MS = 86_400_000;
const MS_PER_SECOND = 1000;
const MAX_CODE_POINT = 0x10ffff;
const SURROGATE_MIN = 0xd800;
const SURROGATE_MAX = 0xdfff;
const HEX_RADIX = 16;
const DECIMAL_RADIX = 10;
const REPLACEMENT = '�';
const OPEN = '<testcase';
const CLOSE = '</testcase>';

const ATTRIBUTE = /([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITY = /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g;
const CONTROL_MAX = 0x1f;
const DELETE = 0x7f;
const C1_MAX = 0x9f;
const HEX_PREFIX_LENGTH = 2;
const CHAR_REF_PREFIX_LENGTH = 1;
const FAILURE_CHILD = /<(?:failure|error)[\s/>]/;
const SKIPPED_CHILD = /<skipped[\s/>]/;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

interface ScannedCase {
  attributes: Map<string, string>;
  body: string;
  end: number;
}

function codePointText(entity: string): string {
  const hex = entity.startsWith('#x');
  const code = Number.parseInt(
    entity.slice(hex ? HEX_PREFIX_LENGTH : CHAR_REF_PREFIX_LENGTH),
    hex ? HEX_RADIX : DECIMAL_RADIX,
  );
  const valid =
    Number.isFinite(code) &&
    code <= MAX_CODE_POINT &&
    (code < SURROGATE_MIN || code > SURROGATE_MAX);
  return valid ? String.fromCodePoint(code) : REPLACEMENT;
}

function unescapeEntities(text: string): string {
  return text.replace(ENTITY, (_match, entity: string) =>
    entity.startsWith('#') ? codePointText(entity) : (NAMED_ENTITIES[entity] ?? REPLACEMENT),
  );
}

function parseAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of tag.matchAll(ATTRIBUTE)) {
    const [, name, double, single] = match;
    if (name !== undefined && !attributes.has(name)) {
      attributes.set(name, unescapeEntities(double ?? single ?? ''));
    }
  }
  return attributes;
}

/** Index of the `>` ending the start tag that begins at `from`, or -1 when it is cut off. */
function findTagEnd(text: string, from: number): number {
  let quote = '';
  for (let i = from; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== '') {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function findOpen(text: string, from: number): number {
  let at = text.indexOf(OPEN, from);
  while (at !== -1 && !/[\s/>]/.test(text.charAt(at + OPEN.length))) {
    at = text.indexOf(OPEN, at + OPEN.length);
  }
  return at;
}

/** Reads the case whose start tag begins at `start`; null when the report is cut inside it. */
function scanCase(text: string, start: number, truncated: boolean): ScannedCase | null {
  const tagEnd = findTagEnd(text, start + OPEN.length);
  if (tagEnd === -1) return null;
  const attributes = parseAttributes(text.slice(start + OPEN.length, tagEnd));
  if (text.charAt(tagEnd - 1) === '/') return { attributes, body: '', end: tagEnd + 1 };
  const close = text.indexOf(CLOSE, tagEnd + 1);
  if (close === -1) {
    if (truncated) return null;
    return { attributes, body: text.slice(tagEnd + 1), end: text.length };
  }
  return { attributes, body: text.slice(tagEnd + 1, close), end: close + CLOSE.length };
}

function toDuration(raw: string | undefined): number {
  const seconds = raw === undefined || raw.trim() === '' ? 0 : Number(raw);
  if (!Number.isFinite(seconds)) return 0;
  return Math.min(MAX_DURATION_MS, Math.max(0, Math.round(seconds * MS_PER_SECOND)));
}

function blankControls(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code <= CONTROL_MAX || (code >= DELETE && code <= C1_MAX) ? ' ' : ch;
  }
  return out;
}

function toName(attributes: Map<string, string>): string {
  const classname = attributes.get('classname') ?? '';
  const name = attributes.get('name') ?? '';
  const full = classname === '' ? name : `${classname} > ${name}`;
  return cleanHead(blankControls(full), MAX_NAME_LENGTH);
}

function toTestTime(scanned: ScannedCase): TestTime {
  let outcome: TestTime['outcome'] = 'passed';
  if (FAILURE_CHILD.test(scanned.body)) outcome = 'failed';
  else if (SKIPPED_CHILD.test(scanned.body)) outcome = 'skipped';
  return {
    name: toName(scanned.attributes),
    durationMs: toDuration(scanned.attributes.get('time')),
    outcome,
  };
}

function rank(a: TestTime, b: TestTime): number {
  const failed = Number(b.outcome === 'failed') - Number(a.outcome === 'failed');
  return failed !== 0 ? failed : b.durationMs - a.durationMs;
}

/**
 * Reads per-test timings from an XML test report. Never throws; text that is not a report
 * gives []. When `truncated`, a test case cut off by the end of the bytes is dropped. Returns
 * at most 2000 results: every failed test first, then the slowest. Names are extracted, not
 * interpreted.
 */
export function readTestReport(bytes: Uint8Array, truncated: boolean): TestTime[] {
  const text = new TextDecoder('utf-8').decode(bytes);
  const found: TestTime[] = [];
  let at = findOpen(text, 0);
  while (at !== -1) {
    const scanned = scanCase(text, at, truncated);
    if (scanned === null) break;
    found.push(toTestTime(scanned));
    at = findOpen(text, scanned.end);
  }
  return found.sort(rank).slice(0, MAX_RESULTS);
}
