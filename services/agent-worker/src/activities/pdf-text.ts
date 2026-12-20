import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { isFilesTool } from '../computer/client.js';
import type { ToolResultBlock } from './tools.js';
import { MAX_TOOL_RESULT_CHARS, VM_OUTPUT_TAINT, wrapUntrusted } from './untrusted-output.js';

export const MAX_PDF_PAGES = 300;
export const MAX_PDF_TEXT_CHARS = 1_048_576;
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

export type PdfFailure = keyof typeof FAILURE_TEXT;
export type PdfOutcome =
  | { ok: true; text: string; totalPages: number; pagesCapped: boolean; textCapped: boolean }
  | { ok: false; kind: PdfFailure };
export interface PdfLimits {
  maxPages: number;
  maxChars: number;
  timeoutMs: number;
}
export const DEFAULT_PDF_LIMITS: PdfLimits = {
  maxPages: MAX_PDF_PAGES,
  maxChars: MAX_PDF_TEXT_CHARS,
  timeoutMs: PDF_TIMEOUT_MS,
};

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

function rangeHeader(r: { start: number; end: number; total: number }, notes: string[]): string {
  const remain = r.total - r.end;
  const next = remain > 0 ? `Continue with offset ${r.end}.` : 'End of text.';
  const line = `PDF text, characters ${r.start}-${r.end} of ${r.total}. ${remain} remain. ${next}`;
  return [line, ...notes].join('\n');
}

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

function capNotes(out: Extract<PdfOutcome, { ok: true }>, limits: PdfLimits): string[] {
  const notes: string[] = [];
  if (out.pagesCapped) {
    notes.push(`Only the first ${limits.maxPages} of ${out.totalPages} pages were read.`);
  }
  if (out.textCapped) notes.push(`The text was cut at ${limits.maxChars} characters.`);
  return notes;
}

export function pdfPageText(
  out: Extract<PdfOutcome, { ok: true }>,
  window: { offset: number; maxChars: number },
  limits: PdfLimits = DEFAULT_PDF_LIMITS,
): string {
  if (out.text === '') return SCANNED_TEXT;
  const total = out.text.length;
  const notes = capNotes(out, limits);
  const widest =
    rangeHeader({ start: total, end: 0, total }, notes).length + String(total).length + 1;
  const start = Math.min(window.offset, total);
  const budget = MAX_TOOL_RESULT_CHARS - widest;
  const end = sliceEnd(out.text, start, window.maxChars, budget);
  return `${rangeHeader({ start, end, total }, notes)}\n${out.text.slice(start, end)}`;
}

function intField(input: unknown, key: string, fallback: number, ceiling: number): number {
  const value = (input as { [k: string]: unknown } | null)?.[key];
  return Number.isInteger(value) && (value as number) >= 0
    ? Math.min(value as number, ceiling)
    : fallback;
}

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

function pdfBytes(body: { [key: string]: unknown }): Uint8Array | undefined {
  const { pdf_base64: data, media_type: type } = body;
  if (typeof data !== 'string' || type !== PDF_MEDIA_TYPE) return undefined;
  return new Uint8Array(Buffer.from(data, 'base64'));
}

type PdfCall = {
  tool: { toolRef: string; action: string };
  call: { toolUseId: string; modelName: string; input: unknown };
};

function findPdf(a: PdfCall, res: { result: Uint8Array; alreadyExecuted: boolean }) {
  if (res.alreadyExecuted || !isFilesTool(a.tool.toolRef)) return undefined;
  if (!FILES_PDF_ACTIONS.has(a.tool.action)) return undefined;
  const body = runtimeBody(res.result);
  if (body?.['error'] === PDF_TOO_LARGE_ERROR) return { tooLarge: true as const };
  return body === undefined ? undefined : { bytes: pdfBytes(body) };
}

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
