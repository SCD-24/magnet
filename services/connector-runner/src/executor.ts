import { Code, ConnectError } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { ExecuteResponseSchema } from '@magnet/guard-proto';
import type { ExecuteRequest, ExecuteResponse } from '@magnet/guard-proto';
import { userUlid } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import { z } from 'zod';
import { egressFetch } from './egress-client.js';
import type { EgressInit, EgressResponse } from './egress-client.js';

/** Input handed to a connector. */
export interface ConnectorInput {
  toolRef: string;
  action: string;
  arguments: unknown;
  /** Raw argument bytes exactly as received (the bytes the Guard hashed). */
  rawArguments: Uint8Array;
  /** JSON-RPC body bytes exactly as the Guard built and signed them; empty when not sent. */
  requestBody: Uint8Array;
  /** HTTP method the execution token was signed for. */
  method: 'GET' | 'POST';
  destination: string;
  credentialHandle: string;
  executionToken: string;
  egressFetch: (url: string, init?: EgressInit) => Promise<EgressResponse>;
}

/** A connector executes one tool's actions; returns result bytes or JSON-serialisable data. */
export interface Connector {
  execute(input: ConnectorInput): Promise<Uint8Array | unknown>;
}

/** Registry of connectors keyed by tool_id. */
export type ConnectorRegistry = ReadonlyMap<string, Connector>;

/** Options for {@link createExecuteHandler}. */
export interface ExecutorOptions {
  connectors?: ConnectorRegistry;
  logger: Logger;
  egressProxyUrl: string;
}

const ULID = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const requestSchema = z.object({
  executionToken: z.string().min(1),
  toolRef: z.string().min(1),
  decisionId: ULID,
  requestId: ULID,
  taskId: ULID,
  agentId: ULID,
  userId: userUlid,
});
const TOOL_REF = /^(?<toolId>[^@:]+)@(?<version>[^:]+):(?<action>.+)$/;
const STATUS_OK = 'ok';
/** Registry id of the MCP connector, which serves every `mcp_`-prefixed tool id. */
export const MCP_CONNECTOR_ID = 'mcp';
const MCP_TOOL_PREFIX = 'mcp_';

function invalid(message: string): ConnectError {
  return new ConnectError(message, Code.InvalidArgument);
}

function parseToolRef(toolRef: string): { toolId: string; action: string } {
  const groups = TOOL_REF.exec(toolRef)?.groups;
  if (groups === undefined) throw invalid('invalid tool_ref');
  return { toolId: groups.toolId as string, action: groups.action as string };
}

function parseMethod(method: string): 'GET' | 'POST' {
  if (method === 'GET' || method === 'POST') return method;
  throw invalid('invalid method');
}

function parseArguments(bytes: Uint8Array): unknown {
  if (bytes.length === 0) return {};
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw invalid('arguments must be JSON');
  }
}

function toBytes(value: Uint8Array | unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  return new TextEncoder().encode(JSON.stringify(value ?? null));
}

function findConnector(
  connectors: ReadonlyMap<string, Connector>,
  toolId: string,
  decisionId: string,
  logger: ExecutorOptions['logger'],
): Connector {
  const connector =
    connectors.get(toolId) ??
    (toolId.startsWith(MCP_TOOL_PREFIX) ? connectors.get(MCP_CONNECTOR_ID) : undefined);
  if (connector === undefined) {
    logger.warn({ decisionId }, 'no connector');
    throw new ConnectError('no_connector', Code.FailedPrecondition);
  }
  return connector;
}

function buildInput(
  req: ExecuteRequest,
  action: string,
  method: 'GET' | 'POST',
  egressProxyUrl: string,
): ConnectorInput {
  return {
    toolRef: req.toolRef,
    action,
    arguments: parseArguments(req.arguments),
    rawArguments: req.arguments,
    requestBody: req.requestBody,
    method,
    destination: req.destination,
    credentialHandle: req.credentialHandle,
    executionToken: req.executionToken,
    egressFetch: (url, init) => egressFetch(egressProxyUrl, req.executionToken, url, init),
  };
}

/**
 * Build the Executor.Execute handler. Never logs the execution token or arguments.
 * @param options - connector registry (empty by default), logger and egress proxy URL.
 * @returns an async unary handler.
 */
export function createExecuteHandler(
  options: ExecutorOptions,
): (req: ExecuteRequest) => Promise<ExecuteResponse> {
  const connectors = options.connectors ?? new Map<string, Connector>();
  return async (req) => {
    if (!requestSchema.safeParse(req).success) throw invalid('invalid execute request');
    const { toolId, action } = parseToolRef(req.toolRef);
    const method = parseMethod(req.method);
    const connector = findConnector(connectors, toolId, req.decisionId, options.logger);
    const out = await connector.execute(buildInput(req, action, method, options.egressProxyUrl));
    options.logger.info({ toolId, decisionId: req.decisionId }, 'executed');
    return create(ExecuteResponseSchema, { result: toBytes(out), status: STATUS_OK });
  };
}
