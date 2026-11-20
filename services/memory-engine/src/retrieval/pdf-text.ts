/**
 * Text of a PDF for the index. A PDF is hostile input and this process holds a database sign-in and
 * an object-store key, so the parser runs in a child process given an empty environment and only
 * three stdio pipes, never in this process or a worker thread.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/** Most pages whose text is read. */
export const MAX_PDF_PAGES = 300;
/** Most characters of extracted text kept (1 MiB). */
export const MAX_PDF_TEXT_CHARS = 1_048_576;
/** Wall-clock limit of one extraction; the child is killed when it passes. */
export const PDF_TIMEOUT_MS = 30_000;
/** Most bytes of the child's answer read (2 MiB); more is a failure. */
export const MAX_PDF_ANSWER_BYTES = 2_097_152;
/** Most extraction children at once. */
export const MAX_PDF_CHILDREN = 2;
const CHILD_HEAP_MB = 256;
const NEWLINE = 0x0a;

/**
 * pdf.js options: no scripting, font, URL, range, stream or XFA work; nothing is fetched and no
 * code is built from PDF content.
 */
export const PDF_OPTIONS = {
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

/** Why an extraction failed. */
export type PdfFailure = 'encrypted' | 'malformed' | 'timeout' | 'failed';
/** The text of a PDF with `[page N]` marks and its page count, or why there is none. */
export type PdfText = { text: string; pages: number } | PdfFailure;
/** Caps of one extraction. */
export interface PdfLimits {
  maxPages: number;
  maxChars: number;
  timeoutMs: number;
}
/** The caps the index uses. */
export const DEFAULT_PDF_LIMITS: PdfLimits = {
  maxPages: MAX_PDF_PAGES,
  maxChars: MAX_PDF_TEXT_CHARS,
  timeoutMs: PDF_TIMEOUT_MS,
};
/** What an extraction runs with; tests replace the source and the spawn function. */
export interface PdfDeps {
  limits: PdfLimits;
  source: string;
  spawn: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
}

/**
 * Body of the extraction child (a CommonJS script run with `-e`). It reads one JSON header line
 * and the PDF bytes from stdin and writes one JSON line to stdout.
 */
export const PDF_CHILD_SOURCE = `
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const all = Buffer.concat(chunks);
  const nl = all.indexOf(10);
  const w = JSON.parse(all.subarray(0, nl).toString('utf8'));
  const data = new Uint8Array(all.subarray(nl + 1));
  extract(w, data).then(answer, (e) =>
    answer({ ok: false, kind: e && e.name === 'PasswordException' ? 'encrypted' : 'malformed' }));
});
function answer(r) { process.stdout.write(JSON.stringify(r) + '\\n', () => process.exit(0)); }
async function pageText(pdf, n) {
  const content = await (await pdf.getPage(n)).getTextContent();
  return content.items.filter((i) => i.str != null).map((i) => i.str + (i.hasEOL ? '\\n' : '')).join('');
}
async function extract(w, data) {
  const { getDocumentProxy } = await import(w.unpdfUrl);
  const pdf = await getDocumentProxy(data, w.options);
  const last = Math.min(pdf.numPages, w.maxPages);
  let text = '';
  for (let n = 1; n <= last && text.length <= w.maxChars; n++) {
    const page = (await pageText(pdf, n)).trim();
    if (page !== '') text += '[page ' + n + ']\\n' + page + '\\n\\n';
  }
  const pages = pdf.numPages;
  await pdf.loadingTask.destroy();
  return { ok: true, text: text.slice(0, w.maxChars), pages };
}
`;

let running = 0;
const waiting: Array<() => void> = [];

/** Wait for one of the child slots. */
async function acquire(): Promise<void> {
  if (running < MAX_PDF_CHILDREN) {
    running++;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
}

/** Hand the slot to the next waiter, or free it. */
function release(): void {
  const next = waiting.shift();
  if (next === undefined) running--;
  else next();
}

/** The extraction an answer line names; anything else is `failed`. */
function parseAnswer(line: string, maxChars: number): PdfText {
  let r: { ok?: unknown; text?: unknown; pages?: unknown; kind?: unknown };
  try {
    r = JSON.parse(line) as typeof r;
  } catch {
    return 'failed';
  }
  if (r.ok === true && typeof r.text === 'string' && Number.isInteger(r.pages)) {
    return { text: r.text.slice(0, maxChars), pages: r.pages as number };
  }
  return r.ok === false && (r.kind === 'encrypted' || r.kind === 'malformed') ? r.kind : 'failed';
}

/** Start the child and write the header line and the bytes to its stdin. */
function startChild(deps: PdfDeps, bytes: Uint8Array): ChildProcess {
  const unpdfUrl = pathToFileURL(createRequire(import.meta.url).resolve('unpdf')).href;
  const { maxPages, maxChars } = deps.limits;
  const header = JSON.stringify({ maxPages, maxChars, options: PDF_OPTIONS, unpdfUrl });
  const child = deps.spawn(
    process.execPath,
    [`--max-old-space-size=${CHILD_HEAP_MB}`, '-e', deps.source],
    { env: {}, stdio: ['pipe', 'pipe', 'ignore'], shell: false, detached: false },
  );
  child.stdin?.on('error', () => undefined);
  child.stdin?.write(`${header}\n`);
  child.stdin?.end(bytes);
  return child;
}

/** Collect the child's stdout up to the answer cap; `over` is set and the child killed past it. */
function collect(child: ChildProcess, state: { chunks: Buffer[]; size: number; over: boolean }) {
  child.stdout?.on('data', (chunk: Buffer) => {
    state.size += chunk.length;
    if (state.size > MAX_PDF_ANSWER_BYTES) {
      state.over = true;
      child.kill('SIGKILL');
    } else if (!state.over) state.chunks.push(chunk);
  });
}

/** Run one child to its answer, its exit or the time limit, whichever comes first. */
function runChild(deps: PdfDeps, bytes: Uint8Array): Promise<PdfText> {
  return new Promise((resolve) => {
    const state = { chunks: [] as Buffer[], size: 0, over: false, timedOut: false };
    const child = startChild(deps, bytes);
    const finish = (out: PdfText): void => {
      clearTimeout(timer);
      resolve(out);
    };
    const timer = setTimeout(() => {
      state.timedOut = true;
      child.kill('SIGKILL');
    }, deps.limits.timeoutMs);
    collect(child, state);
    child.once('error', () => finish('failed'));
    child.once('close', (code: number | null) => {
      if (state.timedOut) return finish('timeout');
      if (state.over || code !== 0) return finish('failed');
      const all = Buffer.concat(state.chunks);
      const end = all.indexOf(NEWLINE);
      if (end < 0) return finish('failed');
      finish(parseAnswer(all.subarray(0, end).toString('utf8'), deps.limits.maxChars));
    });
  });
}

/**
 * Extract the text of a PDF in a child process with an empty environment and three stdio pipes,
 * killed at the time limit; at most two run at once. Never rejects.
 * @param bytes - the PDF.
 * @param deps - caps, child source and spawn function; only tests replace the last two.
 * @returns the text with `[page N]` marks and the page count, or the failure kind.
 */
export async function pdfText(bytes: Uint8Array, deps: Partial<PdfDeps> = {}): Promise<PdfText> {
  const full: PdfDeps = {
    limits: deps.limits ?? DEFAULT_PDF_LIMITS,
    source: deps.source ?? PDF_CHILD_SOURCE,
    spawn: deps.spawn ?? spawn,
  };
  await acquire();
  try {
    return await runChild(full, bytes);
  } catch {
    return 'failed';
  } finally {
    release();
  }
}
