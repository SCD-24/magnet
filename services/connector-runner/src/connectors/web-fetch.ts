import { escapeMarkup, MAX_TOOL_RESULT_CHARS } from '@magnet/runtime-contracts';
import { invalidArgument } from '@magnet/service-kit';
import type { EgressResponse } from '../egress-client.js';
import type { Connector } from '../executor.js';
import { getThroughEgress, headerOf, isFailure } from './egress-util.js';
import { htmlToText } from './html-text.js';
import { JsonPathSyntaxError, parseJsonPath, selectJson } from './json-path.js';
import type { JsonPath } from './json-path.js';

const DEFAULT_MAX_CHARS = 6000;
const MAX_CHARS_LIMIT = 8000;
const WORKER_RESULT_CAP = MAX_TOOL_RESULT_CHARS;
const SAFETY_MARGIN = 100;
const BMP_LIMIT = 0x10000;
const PAIR_UNITS = 2;
const QUOTE_CHARS = 2;
const ERROR_TEXT_CHARS = 2000;
const TITLE_MAX_CHARS = 300;
const STATUS_OK_MIN = 200;
const STATUS_REDIRECT_MIN = 300;
const STATUS_ERROR_MIN = 400;
const SNIFF_BYTES = 1024;
const META_BYTES = 1024;
const DEFAULT_PROXY_TIMEOUT_MS = 20_000;
export const CALLER_MARGIN_MS = 2_000;
const USER_AGENT = 'MagnetBot/1';
const FINAL_URL_HEADER = 'x-magnet-final-url';

const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const TEXT_TYPES = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/xml',
  'application/json',
  'application/xml',
  'application/rss+xml',
  'application/atom+xml',
]);
const ACCEPT = [...HTML_TYPES, ...TEXT_TYPES].join(', ');
const TEXT_SUFFIX = /^[a-z0-9.-]+\/[a-z0-9.+-]+\+(?:json|xml)$/;
const HTML_START = /^<(?:!doctype\s+html|html[\s>]|head[\s>]|body[\s>])/i;
const CONTROL_CHARS = /[^\P{Cc}\t\n\f\r\u007f-\u009f]/u;
const META_CHARSET = /<meta[^>]+charset\s*=\s*["']?\s*([\w:.-]+)/i;
const ENCODED_SLASH = /%2f|%5c/i;
const UTF16_LABEL = /^utf-?16/i;

type Kind = 'html' | 'text';

export interface WebFetchOptions {
  proxyTimeoutMs?: number;
  totalTimeoutMs?: number;
}

export function resolveTotalTimeoutMs(proxyMs: number, totalMs?: number): number {
  const floor = proxyMs + CALLER_MARGIN_MS;
  const total = totalMs ?? floor;
  return total < floor ? floor : total;
}

interface FetchArgs {
  url: string;
  offset: number;
  maxChars: number;
  jsonPath?: JsonPath;
  jsonPathText?: string;
}

function assertHttpUrl(url: string): void {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw invalidArgument('url is malformed');
  }
  if (protocol !== 'http:' && protocol !== 'https:') throw invalidArgument('url must be http(s)');
}

function parseArgs(args: unknown, destination: string): FetchArgs {
  const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  if (typeof a.url !== 'string' || a.url === '') throw invalidArgument('url is required');
  if (a.url !== destination) throw invalidArgument('destination must equal arguments.url');
  assertHttpUrl(a.url);
  const offset = a.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
    throw invalidArgument('offset must be a non-negative integer');
  }
  const requested = a.max_chars ?? DEFAULT_MAX_CHARS;
  if (typeof requested !== 'number' || !Number.isFinite(requested)) {
    throw invalidArgument('max_chars must be a number');
  }
  const maxChars = Math.min(MAX_CHARS_LIMIT, Math.max(1, Math.floor(requested)));
  return { url: a.url, offset, maxChars, ...parseJsonPathArg(a.json_path) };
}

function jsonPathField(args: FetchArgs): { json_path?: string } {
  return args.jsonPathText === undefined ? {} : { json_path: args.jsonPathText };
}

function parseJsonPathArg(raw: unknown): { jsonPath?: JsonPath; jsonPathText?: string } {
  if (raw === undefined) return {};
  if (typeof raw !== 'string') throw invalidArgument('json_path must be a string');
  try {
    return { jsonPath: parseJsonPath(raw), jsonPathText: raw };
  } catch (e) {
    if (e instanceof JsonPathSyntaxError) throw invalidArgument(e.message);
    throw e;
  }
}

function mediaType(contentType: string): string {
  return (contentType.split(';')[0] ?? '').trim().toLowerCase();
}

function charsetOf(contentType: string): string | undefined {
  return /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType)?.[1];
}

function metaCharset(body: Buffer): string | undefined {
  const label = META_CHARSET.exec(body.subarray(0, META_BYTES).toString('latin1'))?.[1];
  return label !== undefined && UTF16_LABEL.test(label) ? 'utf-8' : label;
}

function decode(body: Buffer, contentType: string, kind: Kind): string {
  const label =
    charsetOf(contentType) ?? (kind === 'html' ? metaCharset(body) : undefined) ?? 'utf-8';
  try {
    return new TextDecoder(label).decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

function isUtf8(body: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(body);
    return true;
  } catch {
    return false;
  }
}

function sniff(body: Buffer): Kind | undefined {
  const head = body.subarray(0, SNIFF_BYTES);
  if (head.includes(0)) return undefined;
  const start = head
    .toString('latin1')
    .replace(/^\u00ef\u00bb\u00bf/, '')
    .trimStart();
  if (HTML_START.test(start)) return 'html';
  if (/^[<{[]/.test(start)) return CONTROL_CHARS.test(start) || !isUtf8(body) ? undefined : 'text';
  if (CONTROL_CHARS.test(start) || start.startsWith('%PDF-')) return undefined;
  return isUtf8(body) ? 'text' : undefined;
}

function classify(type: string, body: Buffer): Kind | undefined {
  if (HTML_TYPES.has(type)) return 'html';
  if (TEXT_TYPES.has(type) || TEXT_SUFFIX.test(type)) return 'text';
  return type === '' ? sniff(body) : undefined;
}

function unsupportedUrlDetail(url: string): string | undefined {
  const path = url.split(/[?#]/)[0] ?? '';
  if (path.includes('\\')) return 'backslash in path';
  return ENCODED_SLASH.test(path) ? 'encoded slash in path' : undefined;
}

function resolveLocation(location: string, base: string): string {
  try {
    return new URL(location, base).href;
  } catch {
    return location;
  }
}

function finalUrlOf(res: EgressResponse, args: FetchArgs): string {
  const header = headerOf(res, FINAL_URL_HEADER);
  return header === undefined || header === '' ? args.url : header;
}

function escapedJsonCost(chunk: string): number {
  return escapeMarkup(JSON.stringify(chunk)).length - QUOTE_CHARS;
}

function fitWindow(text: string, offset: number, maxChars: number, budget: number): number {
  const limit = Math.min(text.length, offset + maxChars);
  let end = offset;
  let used = 0;
  while (end < limit) {
    const cp = text.codePointAt(end) ?? 0;
    const units = cp >= BMP_LIMIT ? PAIR_UNITS : 1;
    const cost = escapedJsonCost(text.slice(end, end + units));
    if (end > offset && (end + units > limit || used + cost > budget)) break;
    used += cost;
    end += units;
  }
  return end;
}

function pageWindow(res: EgressResponse, args: FetchArgs, finalUrl: string): object {
  const { url, offset, maxChars } = args;
  const contentType = headerOf(res, 'content-type') ?? '';
  const type = mediaType(contentType);
  const kind = classify(type, res.body);
  if (kind === undefined) {
    return { status: res.status, content_type: type, error: 'unsupported_content_type' };
  }
  const decoded = decode(res.body, contentType, kind);
  const { title, text } =
    kind === 'html' ? htmlToText(decoded, finalUrl) : { title: '', text: decoded };
  const shown = args.jsonPath === undefined ? { text } : filterJson(args.jsonPath, kind, text);
  if ('error' in shown) return { status: res.status, content_type: type, error: shown.error };
  const fields = {
    ...jsonPathField(args),
    url,
    final_url: finalUrl,
    status: res.status,
    content_type: type,
    title: title.slice(0, TITLE_MAX_CHARS),
    offset,
  };
  return withText(fields, shown.text, maxChars);
}

function filterJson(
  path: JsonPath,
  kind: Kind,
  text: string,
): { text: string } | { error: 'not_json' | 'path_not_found' } {
  if (kind !== 'text') return { error: 'not_json' };
  let selected;
  try {
    selected = selectJson(JSON.parse(text), path);
    return selected.found ? { text: JSON.stringify(selected.value) } : { error: 'path_not_found' };
  } catch {
    return { error: 'not_json' };
  }
}

function withText(fields: { offset: number }, text: string, maxChars: number): object {
  const { offset } = fields;
  const probe = { ...fields, next_offset: text.length, total_chars: text.length, text: '' };
  const overhead = escapeMarkup(JSON.stringify(probe)).length;
  const end = fitWindow(text, offset, maxChars, WORKER_RESULT_CAP - SAFETY_MARGIN - overhead);
  return {
    ...probe,
    next_offset: end < text.length ? end : null,
    text: text.slice(offset, end),
  };
}

function summarize(res: EgressResponse, args: FetchArgs): object {
  const { status } = res;
  const finalUrl = finalUrlOf(res, args);
  if (status >= STATUS_REDIRECT_MIN && status < STATUS_ERROR_MIN) {
    const location = headerOf(res, 'location');
    return location === undefined
      ? { status }
      : { status, redirect_to: resolveLocation(location, finalUrl) };
  }
  if (status < STATUS_OK_MIN || status >= STATUS_REDIRECT_MIN) {
    const contentType = headerOf(res, 'content-type') ?? '';
    const type = mediaType(contentType);
    const kind = classify(type, res.body);
    if (kind === undefined) {
      return { status, content_type: type, error: 'unsupported_content_type' };
    }
    return { status, text: decode(res.body, contentType, kind).slice(0, ERROR_TEXT_CHARS) };
  }
  return pageWindow(res, args, finalUrl);
}

export function createWebFetchConnector(options: WebFetchOptions = {}): Connector {
  const proxyTimeoutMs = options.proxyTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  const totalTimeoutMs = resolveTotalTimeoutMs(proxyTimeoutMs, options.totalTimeoutMs);
  return {
    async execute(input) {
      const args = parseArgs(input.arguments, input.destination);
      const detail = unsupportedUrlDetail(args.url);
      if (detail !== undefined) return { error: 'unsupported_url', detail };
      const headers = { accept: ACCEPT, 'user-agent': USER_AGENT };
      const res = await getThroughEgress(input, args.url, headers, totalTimeoutMs, proxyTimeoutMs);
      return isFailure(res) ? res : summarize(res, args);
    },
  };
}
