/**
 * The `json_path` selector of `web_fetch` (Refs #884). A deliberately tiny, non-executable
 * syntax: dotted keys, `[n]` indices, `[*]` and one trailing `.{a,b}` projection. It is a
 * parser plus a bounded walk over already-parsed JSON data: no `eval`, no regex built from
 * input, no functions, and only own properties are ever read.
 *
 *   path    := ['$'] segment* ['.' '{' key (',' key)* '}']
 *   segment := ['.'] key | '[' digits ']' | '[*]'      (the dot is optional only for the first)
 *   key     := [A-Za-z0-9_-]+
 */

export const MAX_PATH_CHARS = 200;
export const MAX_SEGMENTS = 16;
export const MAX_PROJECTED_KEYS = 16;
export const MAX_MATCHES = 5000;

/** Characters from the `.` to the first key of a `.{` projection. */
const PROJECTION_KEYS_AT = 2;
const KEY = /^[A-Za-z0-9_-]+$/;
const INDEX = /^\d{1,9}$/;

type Segment = { kind: 'key'; key: string } | { kind: 'index'; index: number } | { kind: 'all' };

/** A parsed selector. */
export interface JsonPath {
  segments: Segment[];
  /** Keys of the trailing projection, or undefined when there is none. */
  project: string[] | undefined;
}

/** Thrown by {@link parseJsonPath} for a path the syntax does not allow. */
export class JsonPathSyntaxError extends Error {}

function fail(why: string): never {
  throw new JsonPathSyntaxError(why);
}

function readKey(path: string, from: number): { key: string; end: number } {
  let end = from;
  while (end < path.length && /[A-Za-z0-9_-]/.test(path.charAt(end))) end += 1;
  const key = path.slice(from, end);
  if (!KEY.test(key)) fail(`json_path: key expected at position ${from}`);
  return { key, end };
}

function readProjection(path: string, from: number): string[] {
  const close = path.indexOf('}', from);
  if (close !== path.length - 1) fail('json_path: a projection {a,b} must end the path');
  const keys = path.slice(from, close).split(',');
  if (keys.length > MAX_PROJECTED_KEYS) fail('json_path: too many projected keys');
  if (!keys.every((k) => KEY.test(k))) fail('json_path: invalid key in projection');
  return keys;
}

function readBracket(path: string, from: number): { seg: Segment; end: number } {
  const close = path.indexOf(']', from);
  if (close < 0) fail("json_path: missing ']'");
  const inner = path.slice(from + 1, close);
  if (inner === '*') return { seg: { kind: 'all' }, end: close + 1 };
  if (!INDEX.test(inner)) fail('json_path: [n] needs a non-negative integer or [*]');
  return { seg: { kind: 'index', index: Number(inner) }, end: close + 1 };
}

/**
 * Parse a selector.
 * @param path - the `json_path` argument.
 * @returns the parsed selector.
 * @throws JsonPathSyntaxError when the path is empty, too long, too deep or not in the syntax.
 */
export function parseJsonPath(path: string): JsonPath {
  if (path === '' || path.length > MAX_PATH_CHARS) fail('json_path: empty or too long');
  const segments: Segment[] = [];
  let project: string[] | undefined;
  let i = path.startsWith('$') ? 1 : 0;
  while (i < path.length) {
    const c = path.charAt(i);
    if (c === '[') {
      const r = readBracket(path, i);
      segments.push(r.seg);
      i = r.end;
    } else if (c === '.' && path.charAt(i + 1) === '{') {
      project = readProjection(path, i + PROJECTION_KEYS_AT);
      i = path.length;
    } else if (c === '.' || (i === 0 && c !== '$')) {
      const r = readKey(path, c === '.' ? i + 1 : i);
      segments.push({ kind: 'key', key: r.key });
      i = r.end;
    } else {
      fail(`json_path: unexpected character at position ${i}`);
    }
    if (segments.length > MAX_SEGMENTS) fail('json_path: too many segments');
  }
  return { segments, project };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function step(nodes: unknown[], seg: Segment): unknown[] {
  const out: unknown[] = [];
  for (const n of nodes) {
    if (seg.kind === 'key') {
      if (isRecord(n) && Object.hasOwn(n, seg.key)) out.push(n[seg.key]);
    } else if (seg.kind === 'index') {
      if (Array.isArray(n) && seg.index < n.length) out.push(n[seg.index]);
    } else if (Array.isArray(n)) {
      if (pushCapped(out, n)) return out;
    } else if (isRecord(n)) {
      if (pushCapped(out, Object.values(n))) return out;
    }
    if (out.length >= MAX_MATCHES) return out;
  }
  return out;
}

/**
 * Append `items` to `out` one by one, stopping at MAX_MATCHES. A loop, not `out.push(...items)`:
 * spreading a very large array into call arguments overflows the stack (a RangeError).
 * @returns true when the cap was reached.
 */
function pushCapped(out: unknown[], items: readonly unknown[]): boolean {
  for (const item of items) {
    if (out.length >= MAX_MATCHES) return true;
    out.push(item);
  }
  return out.length >= MAX_MATCHES;
}

function projectKeys(value: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  // fromEntries defines own data properties, so a key such as __proto__ cannot reach a prototype.
  return Object.fromEntries(
    keys.filter((k) => Object.hasOwn(value, k)).map((k) => [k, value[k]] as const),
  );
}

/** Outcome of {@link selectJson}. */
export type Selection = { found: true; value: unknown } | { found: false };

/**
 * Apply a parsed selector to parsed JSON.
 * @param doc - the parsed document.
 * @param path - the parsed selector.
 * @returns the selected value (an array of matches when the path has `[*]`), or `found:false`
 *   when a path without `[*]` selects nothing.
 */
export function selectJson(doc: unknown, path: JsonPath): Selection {
  let nodes: unknown[] = [doc];
  const many = path.segments.some((s) => s.kind === 'all');
  for (const seg of path.segments) nodes = step(nodes, seg);
  const { project } = path;
  if (project !== undefined) {
    nodes = nodes.filter(isRecord).map((n) => projectKeys(n, project));
  }
  if (many) return { found: true, value: nodes };
  const [first] = nodes;
  return nodes.length === 0 ? { found: false } : { found: true, value: first };
}
