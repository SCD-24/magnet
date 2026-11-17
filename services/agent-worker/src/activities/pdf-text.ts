/** Text of a PDF for the model: files@1 `view` and `read` answers carrying PDF bytes. */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { isFilesTool } from '../computer/client.js';
import type { ToolResultBlock } from './tools.js';
import { MAX_TOOL_RESULT_CHARS, VM_OUTPUT_TAINT, wrapUntrusted } from './untrusted-output.js';

/** Most pages whose text is read. */
export const MAX_PDF_PAGES = 300;
/** Most characters of extracted text kept (1 MiB). */
export const MAX_PDF_TEXT_CHARS = 1_048_576;
/** Wall-clock limit of one extraction; the worker is terminated when it passes. */
export const PDF_TIMEOUT_MS = 30_000;
const WORKER_OLD_GENERATION_MB = 256;
const WORKER_YOUNG_GENERATION_MB = 32;
const WORKER_STACK_MB = 4;
const PDF_TOO_LARGE_ERROR = 'pdf_too_large';
const PDF_MEDIA_TYPE = 'application/pdf';
const JSON_OBJECT_START = 0x7b;
const FILES_PDF_ACTIONS = new Set(['view', 'read']);
const ESCAPED_LENGTH: Record<string, number> = { '&': 5, '<': 4, '>': 4 };
const HIGH_SURROGATE = /[\uD800-\uDBFF]/;

/**
 * pdf.js options: no scripting, font, URL, range, stream or XFA work; nothing is fetched and no
 * code is built from PDF content. The pdf.js in unpdf 2 has no eval path and ignores
 * isEvalSupported, which stays false for any build that reads it.
 */
const PDF_OPTIONS = {
  verbosity: 0,
  isEvalSupported: false,
  isImageDecoderSupported: false,
  useSystemFonts: false,
  disableFontFace: true,
  enableXfa: false,
  useWasm: false,
  useWorkerFetch: false,
  isOffscreenCanvasSupported: false,
  disableRange: true,
  disableStream: true,
  disableAutoFetch: true,
  standardFontDataUrl: undefined,
  cMapUrl: undefined,
  wasmUrl: undefined,
  iccUrl: undefined,
};

const TOO_LARGE_TEXT =
  'pdf_too_large: this PDF is over the 15 MiB limit, so it cannot be read. Ask the user for a smaller copy or to paste the text.';
const FAILURE_TEXT = {
  encrypted:
    'pdf_encrypted: this PDF is password protected and cannot be read. Ask the user for an unprotected copy or to paste the text.',
  malformed:
    'pdf_unreadable: this PDF could not be read; it may be damaged. Ask the user for another copy or to paste the text.',
  timeout:
    'pdf_timeout: reading this PDF took too long. Ask the user for a smaller copy or to paste the text.',
  failed:
    'pdf_unreadable: this PDF could not be read. Ask the user for another copy or to paste the text.',
};
const SCANNED_TEXT =
  'This PDF has no text I can read. It looks scanned (images only), and scanned PDFs cannot be read yet. Ask the user to paste the text.';

/** Why an extraction failed. */
export type PdfFailure = keyof typeof FAILURE_TEXT;
/** What the extraction read, or why it could not. */
export type PdfOutcome =
  | { ok: true; text: string; totalPages: number; pagesCapped: boolean; textCapped: boolean }
  | { ok: false; kind: PdfFailure };
/** Caps of one extraction. */
export interface PdfLimits {
  maxPages: number;
  maxChars: number;
  timeoutMs: number;
}
/** The caps a tool result uses. */
export const DEFAULT_PDF_LIMITS: PdfLimits = {
  maxPages: MAX_PDF_PAGES,
  maxChars: MAX_PDF_TEXT_CHARS,
  timeoutMs: PDF_TIMEOUT_MS,
};

/**
 * Body of the extraction worker (a CommonJS script run with `eval`, so the same code loads under
 * vitest's TypeScript sources and in the built service). It answers one message and never throws.
 */
export const PDF_WORKER_SOURCE = `
const { parentPort, workerData: w } = require('node:worker_threads');
async function pageText(pdf, n) {
  const content = await (await pdf.getPage(n)).getTextContent();
  return content.items.filter((i) => i.str != null).map((i) => i.str + (i.hasEOL ? '\\n' : '')).join('');
}
async function extract() {
  const { getDocumentProxy } = await import(w.unpdfUrl);
  const pdf = await getDocumentProxy(w.data, w.options);
  const last = Math.min(pdf.numPages, w.maxPages);
  let text = '';
  for (let n = 1; n <= last && text.length <= w.maxChars; n++) {
    const page = (await pageText(pdf, n)).trim();
    if (page !== '') text += '[page ' + n + ']\\n' + page + '\\n\\n';
  }
  const totalPages = pdf.numPages;
  await pdf.loadingTask.destroy();
  return { ok: true, text: text.slice(0, w.maxChars), totalPages,
    pagesCapped: totalPages > w.maxPages, textCapped: text.length > w.maxChars };
}
extract().then(
  (r) => parentPort.postMessage(r),
  (e) => parentPort.postMessage({ ok: false, kind: e && e.name === 'PasswordException' ? 'encrypted' : 'malformed' }),
);
`;

/** A Worker's single answer, or its failure, whichever comes first, within `timeoutMs`. */
function runWorker(source: string, data: Uint8Array, limits: PdfLimits): Promise<PdfOutcome> {
  return new Promise((resolve) => {
    const unpdfUrl = pathToFileURL(createRequire(import.meta.url).resolve('unpdf')).href;
    const workerData = { ...limits, data, options: PDF_OPTIONS, unpdfUrl };
    const worker = new Worker(source, {
      eval: true,
      workerData,
      transferList: [data.buffer as ArrayBuffer],
      resourceLimits: {
        maxOldGenerationSizeMb: WORKER_OLD_GENERATION_MB,
        maxYoungGenerationSizeMb: WORKER_YOUNG_GENERATION_MB,
        stackSizeMb: WORKER_STACK_MB,
      },
    });
    const finish = (outcome: PdfOutcome): void => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ ok: false, kind: 'timeout' }), limits.timeoutMs);
    worker.once('message', finish);
    worker.once('error', () => finish({ ok: false, kind: 'failed' }));
    worker.once('exit', () => finish({ ok: false, kind: 'failed' }));
  });
}

/**
 * Extract the text of a PDF in a worker thread that is terminated at the wall-clock limit, so a
 * parser that never yields cannot hold the event loop. Never rejects.
 * @param bytes - the PDF; copied, the caller keeps its array.
 * @param limits - page, character and time caps.
 * @param source - the worker script; only tests replace it.
 * @returns the text with `[page N]` markers, or the failure kind.
 */
export async function extractPdfText(
  bytes: Uint8Array,
  limits: PdfLimits = DEFAULT_PDF_LIMITS,
  source: string = PDF_WORKER_SOURCE,
): Promise<PdfOutcome> {
  try {
    return await runWorker(source, new Uint8Array(bytes), limits);
  } catch {
    return { ok: false, kind: 'failed' };
  }
}

/** The header lines: the range returned, the total, what remains and where to continue. */
function rangeHeader(r: { start: number; end: number; total: number }, notes: string[]): string {
  const remain = r.total - r.end;
  const next = remain > 0 ? `Continue with offset ${r.end}.` : 'End of text.';
  const line = `PDF text, characters ${r.start}-${r.end} of ${r.total}. ${remain} remain. ${next}`;
  return [line, ...notes].join('\n');
}

/** The end of the slice from `start` that holds at most `limit` characters and `budget` once escaped. */
function sliceEnd(text: string, start: number, limit: number, budget: number): number {
  let end = start;
  let cost = 0;
  while (end < text.length && end - start < limit) {
    cost += ESCAPED_LENGTH[text.charAt(end)] ?? 1;
    if (cost > budget) break;
    end++;
  }
  return end > start && HIGH_SURROGATE.test(text.charAt(end - 1)) ? end - 1 : end;
}

/** Notes for a read that hit a cap. */
function capNotes(out: Extract<PdfOutcome, { ok: true }>, limits: PdfLimits): string[] {
  const notes: string[] = [];
  if (out.pagesCapped) {
    notes.push(`Only the first ${limits.maxPages} of ${out.totalPages} pages were read.`);
  }
  if (out.textCapped) notes.push(`The text was cut at ${limits.maxChars} characters.`);
  return notes;
}

/**
 * The model-facing text of one page of extracted text. The escaped result stays under the tool
 * result cap, and the range stated is the range shown.
 * @param out - a successful extraction.
 * @param window - first character and most characters wanted.
 * @param limits - the caps the extraction used, named in the notes.
 * @returns the unwrapped text.
 */
export function pdfPageText(
  out: Extract<PdfOutcome, { ok: true }>,
  window: { offset: number; maxChars: number },
  limits: PdfLimits = DEFAULT_PDF_LIMITS,
): string {
  if (out.text === '') return SCANNED_TEXT;
  const total = out.text.length;
  const notes = capNotes(out, limits);
  // The longest header: every number at the total's width, "Continue" line included, and the newline.
  const widest =
    rangeHeader({ start: total, end: 0, total }, notes).length + String(total).length + 1;
  const start = Math.min(window.offset, total);
  const budget = MAX_TOOL_RESULT_CHARS - widest;
  const end = sliceEnd(out.text, start, window.maxChars, budget);
  return `${rangeHeader({ start, end, total }, notes)}\n${out.text.slice(start, end)}`;
}

/** A non-negative integer field of the call input, else `fallback`; never above `ceiling`. */
function intField(input: unknown, key: string, fallback: number, ceiling: number): number {
  const value = (input as { [k: string]: unknown } | null)?.[key];
  return Number.isInteger(value) && (value as number) >= 0
    ? Math.min(value as number, ceiling)
    : fallback;
}

/** The JSON object a runtime result holds, or undefined. Nothing else is parsed. */
function runtimeBody(bytes: Uint8Array): { [key: string]: unknown } | undefined {
  if (bytes[0] !== JSON_OBJECT_START) return undefined;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as { [k: string]: unknown })
      : undefined;
  } catch {
    return undefined;
  }
}

/** The PDF bytes in a runtime body, or undefined. */
function pdfBytes(body: { [key: string]: unknown }): Uint8Array | undefined {
  const { pdf_base64: data, media_type: type } = body;
  if (typeof data !== 'string' || type !== PDF_MEDIA_TYPE) return undefined;
  return new Uint8Array(Buffer.from(data, 'base64'));
}

type PdfCall = {
  tool: { toolRef: string; action: string };
  call: { toolUseId: string; modelName: string; input: unknown };
};

/** What a fresh runtime answer holds: the PDF, the too-large error, or neither. */
function findPdf(a: PdfCall, res: { result: Uint8Array; alreadyExecuted: boolean }) {
  if (res.alreadyExecuted || !isFilesTool(a.tool.toolRef)) return undefined;
  if (!FILES_PDF_ACTIONS.has(a.tool.action)) return undefined;
  const body = runtimeBody(res.result);
  if (body?.['error'] === PDF_TOO_LARGE_ERROR) return { tooLarge: true as const };
  return body === undefined ? undefined : { bytes: pdfBytes(body) };
}

/** The tool result of a successful extraction: the requested window, wrapped and tainted. */
function textResult(a: PdfCall, out: Extract<PdfOutcome, { ok: true }>): ToolResultBlock {
  const offset = intField(a.call.input, 'offset', 0, Number.MAX_SAFE_INTEGER);
  const maxChars = intField(
    a.call.input,
    'max_chars',
    MAX_TOOL_RESULT_CHARS,
    MAX_TOOL_RESULT_CHARS,
  );
  const text = pdfPageText(out, { offset, maxChars: Math.max(1, maxChars) });
  const content = wrapUntrusted(a.call.modelName, text);
  return {
    type: 'tool_result',
    toolUseId: a.call.toolUseId,
    content,
    isError: false,
    taint: [VM_OUTPUT_TAINT],
  };
}

/**
 * Map a fresh files@1 `view` or `read` answer that carries a PDF to a tool result: the text of
 * the PDF, in pages, wrapped as untrusted and tainted. `pdf_base64` never leaves this function.
 * A replay (a summary without bytes), another action and any other body return undefined.
 * @param a - the allowed call: its tool and its model input.
 * @param res - the runtime result.
 * @param logger - receives the failure kind and size, never content.
 * @returns the tool result, or undefined when this is not a PDF answer.
 */
export async function pdfToolResult(
  a: PdfCall,
  res: { result: Uint8Array; alreadyExecuted: boolean },
  logger?: { warn(obj: object, msg: string): void },
): Promise<ToolResultBlock | undefined> {
  const found = findPdf(a, res);
  const fields = { type: 'tool_result' as const, toolUseId: a.call.toolUseId, isError: true };
  if (found !== undefined && 'tooLarge' in found) return { ...fields, content: TOO_LARGE_TEXT };
  if (found?.bytes === undefined) return undefined;
  const out = await extractPdfText(found.bytes);
  if (out.ok) return textResult(a, out);
  logger?.warn({ kind: out.kind, sizeBytes: found.bytes.length }, 'pdf text extraction failed');
  return { ...fields, content: FAILURE_TEXT[out.kind] };
}
