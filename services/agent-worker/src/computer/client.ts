import { create } from '@bufbuild/protobuf';
import { createClient } from '@connectrpc/connect';
import type { Transport } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import {
  Computer,
  ExecuteComputerActionRequestSchema,
  ExecuteFileActionRequestSchema,
} from '@magnet/guard-proto';
import { canonicalize } from '@magnet/runtime-contracts';

export const COMPUTER_TOOL_PREFIX = 'computer@';

export const FILES_TOOL_PREFIX = 'files@';

export interface ComputerTls {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

export interface ComputerClientOptions {
  url: string;
  tls?: ComputerTls;
  transport?: Transport;
  actionTimeoutMs?: number;
}

const DEFAULT_ACTION_TIMEOUT_MS = 420_000;

export const EXEC_DEADLINE_MARGIN_MS = 30_000;

const WAIT_FOR_DEFAULT_TIMEOUT_S = 10;
const MS_PER_S = 1000;

const INSTALL_TIMEOUT_S = 600;
const RUNTIME_INSTALL_MARGIN_S = 110;
const WORKER_INSTALL_MARGIN_S = 120;

export const INSTALL_TIMEOUT_MS = INSTALL_TIMEOUT_S * MS_PER_S;

const RUNTIME_INSTALL_MARGIN_MS = RUNTIME_INSTALL_MARGIN_S * MS_PER_S;

const WORKER_INSTALL_MARGIN_MS = WORKER_INSTALL_MARGIN_S * MS_PER_S;

export const INSTALL_DEADLINE_EXTRA_MS =
  INSTALL_TIMEOUT_MS + RUNTIME_INSTALL_MARGIN_MS + WORKER_INSTALL_MARGIN_MS;

const HOME_PATH_PREFIX = '~/';

const FILE_ACTION_TIMEOUT_MS = 60_000;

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
  executionToken: string;
}

export interface ExecuteResult {
  status: string;
  result: Uint8Array;
  contentType?: string;
  alreadyExecuted: boolean;
}

export interface ComputerClient {
  executeComputerAction(input: ExecuteInput): Promise<ExecuteResult>;
  executeFileAction(input: ExecuteInput): Promise<ExecuteResult>;
}

export function isComputerTool(toolRef: string): boolean {
  return toolRef.startsWith(COMPUTER_TOOL_PREFIX);
}

export function isFilesTool(toolRef: string): boolean {
  return toolRef.startsWith(FILES_TOOL_PREFIX);
}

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

export const EXEC_STDOUT_TAIL_CHARS = 12000;
export const EXEC_STDERR_TAIL_CHARS = 4000;
const EARLIER_OUTPUT_CUT = '[earlier output cut]';
const EXEC_TIMED_OUT_TEXT =
  'TIMED OUT: the command was stopped at its timeout_s and everything it started was killed. It did not finish. Do not run it again unchanged.';

function streamTail(text: unknown, max: number, daemonCut: unknown): string {
  const s = typeof text === 'string' ? text : '';
  const cut = daemonCut === true || s.length > max;
  const tail = s.length > max ? s.slice(-max) : s;
  return cut ? `${EARLIER_OUTPUT_CUT}\n${tail}` : tail;
}

const DISCARDED_WRITES_HEADING =
  'discarded writes (the command changed these paths in the working folder; the changes were thrown away):';
const DISCARDED_WRITES_CUT = '[more paths were changed; the list is cut]';

function discardedPaths(d: Json): string[] | undefined {
  const paths = d['paths'];
  if (!Array.isArray(paths) || paths.length === 0) return undefined;
  return paths.every((p) => typeof p === 'string') ? (paths as string[]) : undefined;
}

function discardedText(v: unknown): string {
  const d = asObject(v);
  const paths = d === undefined ? undefined : discardedPaths(d);
  if (d === undefined || paths === undefined) return '';
  const lines = [DISCARDED_WRITES_HEADING, ...paths];
  if (d['truncated'] === true) lines.push(DISCARDED_WRITES_CUT);
  return `\n${lines.join('\n')}`;
}

function execText(o: Json): string {
  const out = streamTail(o['stdout'], EXEC_STDOUT_TAIL_CHARS, o['stdout_truncated']);
  const err = streamTail(o['stderr'], EXEC_STDERR_TAIL_CHARS, o['stderr_truncated']);
  const discarded = discardedText(o['discarded_writes']);
  if (o['timed_out'] === true) {
    return `${EXEC_TIMED_OUT_TEXT}\nstdout (last part):\n${out}\nstderr (last part):\n${err}${discarded}`;
  }
  return `exit_code=${String(o['exit_code'])}\nstdout:\n${out}\nstderr:\n${err}${discarded}`;
}

function resultObject(contentType: string, result: Uint8Array): Json | undefined {
  if (contentType !== JSON_CONTENT_TYPE) return undefined;
  try {
    return asObject(JSON.parse(new TextDecoder().decode(result)));
  } catch {
    return undefined;
  }
}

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

export function buildTransport(options: ComputerClientOptions): Transport {
  if (options.transport !== undefined) return options.transport;
  const { tls } = options;
  if (tls === undefined) throw new Error('Computer TLS material is required');
  if (new URL(options.url).protocol !== 'https:') throw new Error('Computer URL must be https');
  return createGrpcTransport({
    baseUrl: options.url,
    nodeOptions: { cert: tls.cert, key: tls.key, ca: tls.ca },
  });
}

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

function filePath(input: ExecuteInput): unknown {
  const args = input.arguments as { path?: unknown; prefix?: unknown } | null;
  return input.toolRef.endsWith(':list') ? args?.prefix : args?.path;
}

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
