import { create } from '@bufbuild/protobuf';
import { createClient } from '@connectrpc/connect';
import type { Transport } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import {
  Computer,
  ExecuteComputerActionRequestSchema,
  ExecuteFileActionRequestSchema,
} from '@magnet/guard-proto';
import { canonicalize } from '../guard/jcs.js';

/** Tool references the Computer Runtime executes. */
export const COMPUTER_TOOL_PREFIX = 'computer@';

/** Tool references the Computer Runtime executes against the agent's own shared folder. */
export const FILES_TOOL_PREFIX = 'files@';

/** mTLS material for the Computer Runtime connection (identity: agent-worker). */
export interface ComputerTls {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

/** Options for {@link createComputerClient}. `transport` overrides TLS (tests). */
export interface ComputerClientOptions {
  url: string;
  tls?: ComputerTls;
  transport?: Transport;
  /** Deadline for one computer action; must exceed computer-runtime VM_CLAIM_TIMEOUT_SECS by at least 60 s. */
  actionTimeoutMs?: number;
}

/**
 * Default deadline for a computer action: the runtime's 300 s VM wait plus 120 s for the claim,
 * the desktop, the input and the audit.
 */
const DEFAULT_ACTION_TIMEOUT_MS = 420_000;

/**
 * Added to an exec's own deadline on top of the action deadline: the command's `timeout_s` runs
 * after the VM wait, then its output is read back and audited.
 */
export const EXEC_DEADLINE_MARGIN_MS = 30_000;

/** The daemon's default `wait_for` timeout in seconds, used when the call omits `timeout_s`. */
const WAIT_FOR_DEFAULT_TIMEOUT_S = 10;
const MS_PER_S = 1000;

/** The VM daemon's install timeout in seconds. */
const INSTALL_TIMEOUT_S = 600;
/** The runtime's grace past the install timeout, in seconds. */
const RUNTIME_INSTALL_MARGIN_S = 110;
/** The worker's grace past the runtime's install wait, in seconds. */
const WORKER_INSTALL_MARGIN_S = 120;

/**
 * The VM daemon's install timeout, 600 s. Must stay at or above INSTALL_TIMEOUT_S in
 * services/vm-daemon/src/install.rs and services/computer-runtime/src/desktop/deadline.rs.
 */
export const INSTALL_TIMEOUT_MS = INSTALL_TIMEOUT_S * MS_PER_S;

/**
 * The computer-runtime's grace past the install timeout, 110 s: INSTALL_DEADLINE_MARGIN_S in
 * services/computer-runtime/src/desktop/deadline.rs (stop budget 20 s + strip allowance 60 s +
 * answer slack 30 s). Kept equal to it.
 */
const RUNTIME_INSTALL_MARGIN_MS = RUNTIME_INSTALL_MARGIN_S * MS_PER_S;

/**
 * Worker grace on top of the runtime's install wait, 120 s, so the runtime's answer arrives first
 * and a somewhat larger runtime margin still fits.
 */
const WORKER_INSTALL_MARGIN_MS = WORKER_INSTALL_MARGIN_S * MS_PER_S;

/**
 * Added to the action deadline (which already holds the VM wait) for `install_packages`: the
 * install runs after the VM wait. Must stay above the values in services/vm-daemon/src/install.rs
 * and services/computer-runtime/src/desktop/deadline.rs.
 */
export const INSTALL_DEADLINE_EXTRA_MS =
  INSTALL_TIMEOUT_MS + RUNTIME_INSTALL_MARGIN_MS + WORKER_INSTALL_MARGIN_MS;

/** Prefix of a files path in the computer home, which the runtime reads from the VM. */
const HOME_PATH_PREFIX = '~/';

/** Deadline for a files action that involves no VM. */
const FILE_ACTION_TIMEOUT_MS = 60_000;

/** An ALLOWed computer action to carry out. */
export interface ExecuteInput {
  decisionId: string;
  requestId: string;
  taskId: string;
  userId: string;
  agentId: string;
  toolRef: string;
  arguments: unknown;
  destination: string;
  credentialHandle: string;
  /** Bearer credential from the Guard's ALLOW; the runtime verifies it. Never log it. */
  executionToken: string;
}

/** What the desktop answered. `result` is untrusted: it comes from inside the VM. */
export interface ExecuteResult {
  status: string;
  result: Uint8Array;
  /** Media type of `result` (application/json, image/png); empty on a replay's recorded summary and on files results. */
  contentType?: string;
  /** True when the runtime answered from its record of an earlier run; nothing ran again. */
  alreadyExecuted: boolean;
}

/** Client for the Computer Runtime. */
export interface ComputerClient {
  executeComputerAction(input: ExecuteInput): Promise<ExecuteResult>;
  /** Carries out an ALLOWed files action on the agent's shared folder (no desktop involved). */
  executeFileAction(input: ExecuteInput): Promise<ExecuteResult>;
}

/**
 * Whether a tool reference names a computer tool.
 * @param toolRef - pinned tool reference.
 * @returns true for `computer@...`.
 */
export function isComputerTool(toolRef: string): boolean {
  return toolRef.startsWith(COMPUTER_TOOL_PREFIX);
}

/**
 * Whether a tool reference names a files tool.
 * @param toolRef - pinned tool reference.
 * @returns true for `files@...`.
 */
export function isFilesTool(toolRef: string): boolean {
  return toolRef.startsWith(FILES_TOOL_PREFIX);
}

/** Media type of the JSON the VM daemon returns for input, `wait_for` and `set_value` actions. */
const JSON_CONTENT_TYPE = 'application/json';

type Json = Record<string, unknown>;

function asObject(v: unknown): Json | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : undefined;
}

function focusedText(v: unknown): string {
  const f = asObject(v);
  if (f === undefined) return 'none';
  const parts = [f['role'], f['name'], f['value']].filter((p) => typeof p === 'string' && p !== '');
  const title = typeof f['window_title'] === 'string' ? f['window_title'] : '';
  if (parts.length === 0) return `window ${JSON.stringify(title)}`;
  return `${parts.map((p) => JSON.stringify(p)).join(' ')} in ${JSON.stringify(title)}`;
}

function changedText(v: unknown): string {
  if (v === true) return 'yes';
  return v === false ? 'no' : 'unknown';
}

function boundsText(v: unknown): string {
  if (!Array.isArray(v)) return '';
  return ` at [${v.filter((n) => typeof n === 'number').join(',')}]`;
}

function waitText(o: Json): string {
  const m = asObject(o['match']);
  const at =
    m === undefined
      ? ''
      : ` ${String(m['role'])} ${JSON.stringify(m['name'])}${boundsText(m['bounds'])}`;
  return `found=${String(o['found'])} waited_ms=${String(o['waited_ms'])}${at}`;
}

function setValueText(o: Json): string {
  const id = `ok=${String(o['ok'])} role=${JSON.stringify(o['role'])} name=${JSON.stringify(o['name'])}`;
  return `${id} value_after=${JSON.stringify(o['value_after'])} `;
}

/**
 * Characters of an exec's stdout kept, from the end. With {@link EXEC_STDERR_TAIL_CHARS} and the
 * headings it stays within the 24,000-character cap on computer text (MAX_COMPUTER_TEXT_CHARS).
 */
export const EXEC_STDOUT_TAIL_CHARS = 12000;
/** Characters of an exec's stderr kept, from the end. */
export const EXEC_STDERR_TAIL_CHARS = 4000;
/** Put before an exec stream whose start was cut, here or by the daemon's own cap. */
const EARLIER_OUTPUT_CUT = '[earlier output cut]';
const EXEC_TIMED_OUT_TEXT =
  'TIMED OUT: the command was stopped at its timeout_s and everything it started was killed. It did not finish. Do not run it again unchanged.';

/**
 * The last `max` characters of one exec stream, behind the cut marker when anything was dropped.
 * @param text - the stream as the daemon returned it.
 * @param max - characters to keep.
 * @param daemonCut - the daemon's `*_truncated` flag.
 * @returns the tail.
 */
function streamTail(text: unknown, max: number, daemonCut: unknown): string {
  const s = typeof text === 'string' ? text : '';
  const cut = daemonCut === true || s.length > max;
  const tail = s.length > max ? s.slice(-max) : s;
  return cut ? `${EARLIER_OUTPUT_CUT}\n${tail}` : tail;
}

/** Heading of the paths a safe exec changed in its working folder. */
const DISCARDED_WRITES_HEADING =
  'discarded writes (the command changed these paths in the working folder; the changes were thrown away):';
/** Put after the discarded paths when the daemon cut the list. */
const DISCARDED_WRITES_CUT = '[more paths were changed; the list is cut]';

/**
 * The paths of a `discarded_writes` object, or undefined unless they are a non-empty string array.
 * @param d - the object.
 * @returns the paths.
 */
function discardedPaths(d: Json): string[] | undefined {
  const paths = d['paths'];
  if (!Array.isArray(paths) || paths.length === 0) return undefined;
  return paths.every((p) => typeof p === 'string') ? (paths as string[]) : undefined;
}

/**
 * The discarded-writes part of an exec result, starting with a newline, or '' when there is none.
 * @param v - the daemon's `discarded_writes` field.
 * @returns the part to append.
 */
function discardedText(v: unknown): string {
  const d = asObject(v);
  const paths = d === undefined ? undefined : discardedPaths(d);
  if (d === undefined || paths === undefined) return '';
  const lines = [DISCARDED_WRITES_HEADING, ...paths];
  if (d['truncated'] === true) lines.push(DISCARDED_WRITES_CUT);
  return `\n${lines.join('\n')}`;
}

/**
 * Render an exec result: TIMED OUT first when it timed out, else its exit code, then the tails of
 * stdout and stderr, in that order, then any discarded writes.
 * @param o - the daemon's exec JSON.
 * @returns the text for the model.
 */
function execText(o: Json): string {
  const out = streamTail(o['stdout'], EXEC_STDOUT_TAIL_CHARS, o['stdout_truncated']);
  const err = streamTail(o['stderr'], EXEC_STDERR_TAIL_CHARS, o['stderr_truncated']);
  const discarded = discardedText(o['discarded_writes']);
  if (o['timed_out'] === true) {
    return `${EXEC_TIMED_OUT_TEXT}\nstdout (last part):\n${out}\nstderr (last part):\n${err}${discarded}`;
  }
  return `exit_code=${String(o['exit_code'])}\nstdout:\n${out}\nstderr:\n${err}${discarded}`;
}

/** The JSON object of a JSON computer result, or undefined for anything else. */
function resultObject(contentType: string, result: Uint8Array): Json | undefined {
  if (contentType !== JSON_CONTENT_TYPE) return undefined;
  try {
    return asObject(JSON.parse(new TextDecoder().decode(result)));
  } catch {
    return undefined;
  }
}

/**
 * Render a JSON computer result for the model: an exec as its exit code (or TIMED OUT) and output
 * tails, a `wait_for` as `found=... waited_ms=...`, else `changed=... focused=...` (plus the
 * `set_value` outcome and any observation error). Returns undefined for anything else so the
 * caller keeps the raw bytes.
 * @param contentType - media type the runtime reported.
 * @param result - result bytes; untrusted, they come from inside the VM.
 * @returns the text, or undefined when the result is not a recognised JSON object.
 */
export function formatComputerResult(contentType: string, result: Uint8Array): string | undefined {
  const o = resultObject(contentType, result);
  if (o === undefined) return undefined;
  if ('exit_code' in o && 'timed_out' in o) return execText(o);
  if ('found' in o) return waitText(o);
  if (!('changed' in o) && !('focused' in o)) return undefined;
  const set = 'value_after' in o ? setValueText(o) : '';
  const err = typeof o['observation_error'] === 'string' ? ` (${o['observation_error']})` : '';
  return `${set}changed=${changedText(o['changed'])} focused=${focusedText(o['focused'])}${err}`;
}

/**
 * The transport for the Computer Runtime: the injected one, else gRPC over https with mTLS.
 * @param options - Computer URL and mTLS material (or an injected transport).
 * @returns the transport.
 */
export function buildTransport(options: ComputerClientOptions): Transport {
  if (options.transport !== undefined) return options.transport;
  const { tls } = options;
  if (tls === undefined) throw new Error('Computer TLS material is required');
  // Without https: Node's HTTP/2 client would speak plaintext h2c and skip mTLS.
  if (new URL(options.url).protocol !== 'https:') throw new Error('Computer URL must be https');
  return createGrpcTransport({
    baseUrl: options.url,
    nodeOptions: { cert: tls.cert, key: tls.key, ca: tls.ca },
  });
}

/** The wire fields shared by the computer and files requests; arguments are RFC 8785 bytes. */
function requestFields(input: ExecuteInput) {
  return {
    decisionId: input.decisionId,
    requestId: input.requestId,
    taskId: input.taskId,
    userId: input.userId,
    agentId: input.agentId,
    toolRef: input.toolRef,
    arguments: canonicalize(input.arguments),
    destination: input.destination,
    credentialHandle: input.credentialHandle,
    executionToken: input.executionToken,
  };
}

/**
 * The deadline of one computer action: an exec also gets its `timeout_s` and a margin, and
 * `install_packages` gets the install timeout and margins.
 */
function computerDeadlineMs(input: ExecuteInput, actionTimeoutMs: number): number {
  if (input.toolRef.endsWith(':install_packages'))
    return actionTimeoutMs + INSTALL_DEADLINE_EXTRA_MS;
  const isWait = input.toolRef.endsWith(':wait_for');
  const isExec = input.toolRef.endsWith(':exec') || input.toolRef.endsWith(':exec_root');
  if (!isWait && !isExec) return actionTimeoutMs;
  const args = input.arguments as { timeout_s?: unknown } | null;
  const t = typeof args === 'object' && args !== null ? args.timeout_s : undefined;
  const valid = typeof t === 'number' && Number.isFinite(t) && t > 0;
  if (!valid && !isWait) return actionTimeoutMs;
  const seconds = valid ? t : WAIT_FOR_DEFAULT_TIMEOUT_S;
  return actionTimeoutMs + seconds * MS_PER_S + EXEC_DEADLINE_MARGIN_MS;
}

/** The path a files action names: `prefix` for a list, `path` for the rest. */
function filePath(input: ExecuteInput): unknown {
  const args = input.arguments as { path?: unknown; prefix?: unknown } | null;
  return input.toolRef.endsWith(':list') ? args?.prefix : args?.path;
}

/** The deadline of one files action: a '~/' path reaches the VM, so it gets the computer deadline. */
function fileDeadlineMs(input: ExecuteInput, actionTimeoutMs: number): number {
  const path = filePath(input);
  const home = typeof path === 'string' && path.startsWith(HOME_PATH_PREFIX);
  return home ? actionTimeoutMs : FILE_ACTION_TIMEOUT_MS;
}

function toResult(res: ExecuteResult): ExecuteResult {
  return {
    status: res.status,
    result: res.result,
    ...(res.contentType !== undefined && { contentType: res.contentType }),
    alreadyExecuted: res.alreadyExecuted,
  };
}

/**
 * Create a Computer Runtime client. Each call carries a deadline. Errors propagate unchanged; the
 * caller decides which are retryable. Arguments are sent as RFC 8785 bytes so the runtime
 * recomputes the Action Hash.
 * @param options - Computer URL and mTLS material (or an injected transport).
 * @returns a client exposing executeComputerAction and executeFileAction.
 */
export function createComputerClient(options: ComputerClientOptions): ComputerClient {
  const rpc = createClient(Computer, buildTransport(options));
  const timeoutMs = options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
  return {
    executeComputerAction: async (input) => {
      const request = create(ExecuteComputerActionRequestSchema, requestFields(input));
      const deadline = computerDeadlineMs(input, timeoutMs);
      return toResult(await rpc.executeComputerAction(request, { timeoutMs: deadline }));
    },
    executeFileAction: async (input) => {
      const request = create(ExecuteFileActionRequestSchema, requestFields(input));
      return toResult(
        await rpc.executeFileAction(request, { timeoutMs: fileDeadlineMs(input, timeoutMs) }),
      );
    },
  };
}
