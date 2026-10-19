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
}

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
}

/** What the desktop answered. `result` is untrusted: it comes from inside the VM. */
export interface ExecuteResult {
  status: string;
  result: Uint8Array;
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
  };
}

/**
 * Create a Computer Runtime client. Errors propagate unchanged; the caller decides which are
 * retryable. Arguments are sent as RFC 8785 bytes so the runtime recomputes the Action Hash.
 * @param options - Computer URL and mTLS material (or an injected transport).
 * @returns a client exposing executeComputerAction and executeFileAction.
 */
export function createComputerClient(options: ComputerClientOptions): ComputerClient {
  const rpc = createClient(Computer, buildTransport(options));
  return {
    executeComputerAction: async (input) => {
      const res = await rpc.executeComputerAction(
        create(ExecuteComputerActionRequestSchema, requestFields(input)),
      );
      return { status: res.status, result: res.result, alreadyExecuted: res.alreadyExecuted };
    },
    executeFileAction: async (input) => {
      const res = await rpc.executeFileAction(
        create(ExecuteFileActionRequestSchema, requestFields(input)),
      );
      return { status: res.status, result: res.result, alreadyExecuted: res.alreadyExecuted };
    },
  };
}
