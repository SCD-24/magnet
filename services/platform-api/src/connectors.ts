import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { PreviewConnectorRequest, RegisterConnectorRequest } from '@magnet/api-contract';
import type {
  ConnectorListItem,
  ConnectorToolRef,
  PreviewConnectorResponse,
  RegisterConnectorResponse,
} from '@magnet/api-contract';
import { listUserSecrets, withUserContext } from '@magnet/db';
import type { ToolAdmin } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import type { z } from 'zod';
import { sendUpstreamError } from './upstream-errors.js';

/** Path of the connector list (GET). */
export const CONNECTORS_PATH = '/v1/connectors';
/** Path of registering a custom connector (POST). */
export const CUSTOM_CONNECTOR_PATH = '/v1/connectors/custom';
/** Path of previewing a custom connector (POST). */
export const CUSTOM_PREVIEW_PATH = '/v1/connectors/custom/preview';

/** Dependencies of the connector routes. */
export interface ConnectorsDeps {
  pool: pg.Pool;
  /** Tool registry client; absent when TOOL_REGISTRY_URL is unset (routes answer 503). */
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
}

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_UNPROCESSABLE = 422;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 65_536;
const USER_HANDLE_PREFIX = 'user.';

/** One request to a connector route. */
interface Ctx {
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
  tools: Client<typeof ToolAdmin>;
  pool: pg.Pool;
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

/**
 * Whether a request is one of the connector routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isConnectorsRoute(method: string | undefined, path: string): boolean {
  if (path === CONNECTORS_PATH) return method === 'GET';
  return (path === CUSTOM_CONNECTOR_PATH || path === CUSTOM_PREVIEW_PATH) && method === 'POST';
}

/** Answer a failed registry call with its fixed message; unmapped failures are 502 or 503. */
function failRegistry(res: ServerResponse, err: unknown): void {
  const mapped =
    err instanceof ConnectError ? (BY_MESSAGE[err.rawMessage] ?? BY_CODE[err.code]) : undefined;
  if (mapped === undefined) return sendUpstreamError(res, err, 'registry_unavailable');
  sendError(res, ...mapped);
}

/** The validated body, or undefined after answering 400 (naming the bad fields) / 413. */
async function parseBody<T>(c: Ctx, schema: z.ZodType<T>): Promise<T | undefined> {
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

/**
 * Whether a credential handle may be used with a URL: empty, or `user.<name>` of one of the
 * caller's own secrets that is set and bound to the URL's host.
 */
async function handleUsable(c: Ctx, url: string, handle: string): Promise<boolean> {
  if (handle === '') return true;
  if (!handle.startsWith(USER_HANDLE_PREFIX)) return false;
  const name = handle.slice(USER_HANDLE_PREFIX.length);
  const host = new URL(url).hostname.toLowerCase();
  const rows = await withUserContext(c.pool, c.userId, async (client) => {
    await client.query('SET LOCAL ROLE platform_api_secrets');
    return listUserSecrets(client, c.userId);
  });
  return rows.some((r) => r.name === name && r.status === 'set' && r.host.toLowerCase() === host);
}

/** Whether the handle is usable; answers 422 with one fixed message otherwise. */
async function credentialAllowed(c: Ctx, url: string, handle: string): Promise<boolean> {
  if (await handleUsable(c, url, handle)) return true;
  sendError(c.res, HTTP_UNPROCESSABLE, 'credential_not_usable', 'credential handle is not usable');
  return false;
}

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

const toRef = (t: { toolId: string; name: string; version: number }): ConnectorToolRef => ({
  id: t.toolId,
  name: t.name,
  version: t.version,
});

async function preview(c: Ctx): Promise<void> {
  const body = await parseBody(c, PreviewConnectorRequest);
  if (body === undefined) return;
  const credentialHandle = body.credential_handle ?? '';
  if (!(await credentialAllowed(c, body.url, credentialHandle))) return;
  try {
    const r = await c.tools.previewMcpServer({ url: body.url, credentialHandle, userId: c.userId });
    const out: PreviewConnectorResponse = {
      schema_hash: r.schemaHash,
      tools: r.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: jsonObject(t.inputSchemaJson),
        lint_findings: t.lintFindings,
        annotations: jsonObject(t.annotationsJson),
        proposed_class:
          t.proposedClass as PreviewConnectorResponse['tools'][number]['proposed_class'],
      })),
    };
    sendJson(c.res, HTTP_OK, out);
  } catch (err) {
    failRegistry(c.res, err);
  }
}

async function register(c: Ctx): Promise<void> {
  const body = await parseBody(c, RegisterConnectorRequest);
  if (body === undefined) return;
  if (!(await credentialAllowed(c, body.url, body.credential_handle))) return;
  try {
    const r = await c.tools.registerMcpServer({
      ...{ userId: c.userId, url: body.url, authMethod: '', prefix: body.prefix },
      ...{
        credentialHandle: body.credential_handle,
        expectedSchemaHash: body.expected_schema_hash,
      },
      riskClasses: body.risk_classes,
    });
    const out: RegisterConnectorResponse = { id: r.id, tools: r.tools.map(toRef) };
    sendJson(c.res, HTTP_CREATED, out);
  } catch (err) {
    failRegistry(c.res, err);
  }
}

async function list(c: Ctx): Promise<void> {
  try {
    const r = await c.tools.listMcpServers({ userId: c.userId });
    const out: ConnectorListItem[] = r.servers.map((s) => ({
      ...{ id: s.id, url: s.url, prefix: s.prefix },
      ...{ credential_handle: s.credentialHandle, schema_hash: s.schemaHash },
      tools: s.tools.map(toRef),
    }));
    sendJson(c.res, HTTP_OK, out);
  } catch (err) {
    failRegistry(c.res, err);
  }
}

/**
 * Handle the connector routes: `POST /v1/connectors/custom/preview` (introspect a remote MCP
 * server and hash its tools), `POST /v1/connectors/custom` (register it against the reviewed
 * schema hash) and `GET /v1/connectors` (the caller's servers). A credential handle must be empty
 * or `user.<name>` of the caller's own set secret bound to the URL's host, else 422 before any
 * registry call.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when no connector route matches.
 */
export function dispatchConnectors(
  deps: ConnectorsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isConnectorsRoute(req.method, path)) return null;
  if (deps.toolAdmin === undefined) {
    sendError(res, HTTP_UNAVAILABLE, 'tool_admin_unavailable', 'tool admin unavailable');
    return Promise.resolve();
  }
  const c = { userId, req, res, tools: deps.toolAdmin, pool: deps.pool };
  if (path === CONNECTORS_PATH) return list(c);
  return path === CUSTOM_PREVIEW_PATH ? preview(c) : register(c);
}
