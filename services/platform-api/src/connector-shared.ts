import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { ConnectorToolRef, PreviewConnectorResponse } from '@magnet/api-contract';
import type { ToolAdmin } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import type { z } from 'zod';
import { sendUpstreamError } from './upstream-errors.js';

/** Path of one connection (DELETE disconnects it). */
export const CONNECTION_PATH = /^\/v1\/connections\/([^/]+)$/;

export const HTTP_OK = 200;
export const HTTP_CREATED = 201;
export const HTTP_BAD_REQUEST = 400;
export const HTTP_UNPROCESSABLE = 422;
export const HTTP_UNAVAILABLE = 503;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const MAX_BODY_BYTES = 65_536;
export const CONN_HANDLE_PREFIX = 'conn.';

/** One request to a connector route. */
export interface Ctx {
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
  tools: Client<typeof ToolAdmin>;
  pool: pg.Pool;
  logger?: Logger | undefined;
}

/** Fixed answer per registry message; the server's own text is never sent. */
const BY_MESSAGE: Record<string, [number, string, string]> = {
  schema_changed_since_review: [
    HTTP_CONFLICT,
    'schema_changed_since_review',
    'the server tools changed since the preview; review them again',
  ],
  mcp_server_private: [
    HTTP_UNPROCESSABLE,
    'mcp_server_private',
    'the server address is not reachable from here',
  ],
  mcp_refresh_unsupported: [
    HTTP_UNPROCESSABLE,
    'mcp_refresh_unsupported',
    'the server does not support refreshing',
  ],
  prefix_in_use: [HTTP_CONFLICT, 'prefix_in_use', 'the prefix is already in use'],
};

/** Fixed answer per registry code, for messages {@link BY_MESSAGE} does not know. */
const BY_CODE: Partial<Record<Code, [number, string, string]>> = {
  [Code.InvalidArgument]: [
    HTTP_BAD_REQUEST,
    'invalid_argument',
    'the registry refused the request',
  ],
  [Code.FailedPrecondition]: [HTTP_UNPROCESSABLE, 'precondition_failed', 'precondition failed'],
  [Code.AlreadyExists]: [HTTP_CONFLICT, 'already_exists', 'the connector already exists'],
};

/** The fixed answer for a registry failure, if it has one. */
export const mappedRegistry = (err: unknown): [number, string, string] | undefined =>
  err instanceof ConnectError ? (BY_MESSAGE[err.rawMessage] ?? BY_CODE[err.code]) : undefined;

/** Answer a failed registry call with its fixed message; unmapped failures are 502 or 503. */
export function failRegistry(res: ServerResponse, err: unknown): void {
  const mapped = mappedRegistry(err);
  if (mapped === undefined) return sendUpstreamError(res, err, 'registry_unavailable');
  sendError(res, ...mapped);
}

/** The validated body, or undefined after answering 400 (naming the bad fields) / 413. */
export async function parseBody<T>(
  c: Ctx,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
): Promise<T | undefined> {
  let raw: unknown;
  try {
    raw = await readJsonBody(c.req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(c.res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
      return undefined;
    }
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fields = parsed.error.issues.flatMap((i) =>
    i.code === 'unrecognized_keys' ? i.keys : i.path.map(String),
  );
  const detail = fields.length > 0 ? [...new Set(fields)].join(', ') : 'body';
  sendError(c.res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
  return undefined;
}

/** A registry tool as the API's tool reference. */
export const toRef = (t: { toolId: string; name: string; version: number }): ConnectorToolRef => ({
  id: t.toolId,
  name: t.name,
  version: t.version,
});

/** A JSON object from registry text; empty or malformed text gives an empty object. */
function jsonObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** The registry's `PreviewMcpServer` answer, as far as the API reads it. */
interface RegistryPreview {
  schemaHash: string;
  tools: {
    name: string;
    description: string;
    inputSchemaJson: string;
    lintFindings: string[];
    annotationsJson: string;
    proposedClass: string;
  }[];
}

/** A registry preview as the API's preview response (without a connection id). */
export const toPreview = (r: RegistryPreview): PreviewConnectorResponse => ({
  schema_hash: r.schemaHash,
  tools: r.tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: jsonObject(t.inputSchemaJson),
    lint_findings: t.lintFindings,
    annotations: jsonObject(t.annotationsJson),
    proposed_class: t.proposedClass as PreviewConnectorResponse['tools'][number]['proposed_class'],
  })),
});
