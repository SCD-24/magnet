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

/** Deadline for a files action; no VM is involved. */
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

function buildTransport(options: ComputerClientOptions): Transport {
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
  if (!input.toolRef.endsWith(':exec')) return actionTimeoutMs;
  const args = input.arguments as { timeout_s?: unknown } | null;
  const t = typeof args === 'object' && args !== null ? args.timeout_s : undefined;
  if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0) return actionTimeoutMs;
  return actionTimeoutMs + t * MS_PER_S + EXEC_DEADLINE_MARGIN_MS;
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
      return toResult(await rpc.executeFileAction(request, { timeoutMs: FILE_ACTION_TIMEOUT_MS }));
    },
  };
}
