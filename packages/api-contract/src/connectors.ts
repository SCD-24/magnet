import { z } from 'zod';
import { Zod3Datetime, Zod3Url } from './errors.js';
import { ToolRisk } from './tool-catalog.js';
import { isBlockedHeaderName } from './secrets.js';

/** A custom connector prefix: a lowercase letter, then up to 23 lowercase letters, digits or `_`. */
const PREFIX_PATTERN = /^[a-z][a-z0-9_]{0,23}$/;
/**
 * A credential handle is empty (no credential), a `user.` token with a name after the dot, or
 * `conn.<ULID>` naming one of the caller's connections.
 */
const CREDENTIAL_HANDLE_PATTERN = /^(user\.\S+|conn\.[0-7][0-9A-HJKMNP-TV-Z]{25})?$/;
/** A schema hash is hex digits only. */
const SCHEMA_HASH_PATTERN = /^[0-9a-f]+$/i;
/** Longest connection name, as the registry stores it. */
const MAX_CONNECTION_NAME_CHARS = 128;
/** An HTTP header name: letters, digits and `-`. */
const HEADER_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
/** An auth scheme such as `Bearer`; empty sends the bare key. */
const SCHEME_PATTERN = /^[A-Za-z]{0,32}$/;
/** An API key: printable ASCII without spaces, so it can never break out of its header. */
const API_KEY_PATTERN = /^[\x21-\x7e]{1,4096}$/;
/** A connection id (ULID). */
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const url = Zod3Url.refine((value) => value.startsWith('https://'), {
  error: 'url must be https',
});
const prefix = z.string().regex(PREFIX_PATTERN, 'prefix must match ^[a-z][a-z0-9_]{0,23}$');
const credentialHandle = z
  .string()
  .regex(
    CREDENTIAL_HANDLE_PATTERN,
    'credential_handle must be empty, a user.<name> token or conn.<connection id>',
  );
const schemaHash = z.string().regex(SCHEMA_HASH_PATTERN, 'schema hash must be hex digits');
const connectionName = z.string().trim().min(1).max(MAX_CONNECTION_NAME_CHARS);
const apiKey = z.string().regex(API_KEY_PATTERN, 'api_key must be 1-4096 printable characters');
const header = z
  .string()
  .regex(HEADER_PATTERN, 'header must be an HTTP header name')
  .refine((value) => !isBlockedHeaderName(value), 'header must not be a blocked header');
const scheme = z.string().regex(SCHEME_PATTERN, 'scheme must be letters only');
const connectionId = z.string().regex(ULID_PATTERN, 'connection_id must be a connection id');

/** One lint finding on a tool the connector exposes. */
export const ConnectorLintFinding = z.object({
  code: z.string().min(1),
  message: z.string(),
});
/** Inferred type of {@link ConnectorLintFinding}. */
export type ConnectorLintFinding = z.infer<typeof ConnectorLintFinding>;

const previewFields = z
  .object({
    url,
    credential_handle: credentialHandle.optional(),
    api_key: apiKey.optional(),
    name: connectionName.optional(),
    header: header.optional(),
    scheme: scheme.optional(),
  })
  .strict();
/** Key fields of a preview that only make sense together with `api_key`. */
const KEY_ONLY_FIELDS = ['name', 'header', 'scheme'] as const;

/** A preview's key fields need `api_key`, which in turn excludes a non-empty credential handle. */
function checkPreviewKey(v: z.infer<typeof previewFields>, ctx: z.RefinementCtx): void {
  const issue = (field: string, message: string) =>
    ctx.addIssue({ code: 'custom', path: [field], message });
  if (v.api_key === undefined) {
    for (const k of KEY_ONLY_FIELDS) if (v[k] !== undefined) issue(k, `${k} needs api_key`);
  } else if ((v.credential_handle ?? '') !== '') {
    issue('credential_handle', 'credential_handle and api_key are exclusive');
  }
}

/**
 * Request body of the custom connector preview route. Strict.
 *
 * Without `api_key` it previews with `credential_handle` (empty or absent: no credential) and
 * creates nothing. With `api_key` (write-only, never in a response, a log line or an error) the
 * route first creates a connection: registry `CreateConnection` (`name`, default the URL's
 * hostname), broker `PutApiKey` (sent to the URL's host only, in `header`, default
 * `Authorization`, as `<scheme> <key>`, default scheme `Bearer`, empty sends the bare key), then
 * previews with `conn.<id>` and answers the preview plus `connection_id`. That connection is
 * active and unbound: register it with `RegisterConnectorRequest.connection_id`, or cancel with
 * `DELETE /v1/connections/:id`. If storing the key or the preview fails, the connection and the
 * key are removed and the answer is a {@link ConnectFailureBody} (`failed_step` `put_api_key` or
 * `preview_server`). `name`, `header` and `scheme` need `api_key`; `api_key` with a non-empty
 * `credential_handle` is refused.
 */
export const PreviewConnectorRequest = previewFields.superRefine(checkPreviewKey);
/** Inferred type of {@link PreviewConnectorRequest}. */
export type PreviewConnectorRequest = z.infer<typeof PreviewConnectorRequest>;

/** One tool a preview lists. `annotations` is an untrusted hint from the server, never a risk decision. */
export const ConnectorPreviewTool = z.object({
  name: z.string().min(1),
  description: z.string(),
  input_schema: z.record(z.string(), z.unknown()),
  lint_findings: z.array(z.string()),
  annotations: z.record(z.string(), z.unknown()),
  proposed_class: ToolRisk,
});
/** Inferred type of {@link ConnectorPreviewTool}. */
export type ConnectorPreviewTool = z.infer<typeof ConnectorPreviewTool>;

/**
 * Response of the custom connector preview route. `connection_id` is present only when the
 * request carried `api_key`: the id of the new, unbound connection holding the key.
 */
export const PreviewConnectorResponse = z.object({
  tools: z.array(ConnectorPreviewTool),
  schema_hash: schemaHash,
  connection_id: connectionId.optional(),
});
/** Inferred type of {@link PreviewConnectorResponse}. */
export type PreviewConnectorResponse = z.infer<typeof PreviewConnectorResponse>;

/**
 * Request body of the custom connector register route. Strict.
 *
 * With `connection_id` (from a preview with `api_key`) the server is bound to that existing
 * connection with credential handle `conn.<connection_id>`; no connection is created and no key
 * is stored. `credential_handle` must then be empty or `conn.<connection_id>`. The connection
 * must be the caller's, active, for the URL's host and not yet bound to a server, else 422
 * `credential_not_usable`. A failed registration leaves the connection in place for a retry.
 */
export const RegisterConnectorRequest = z
  .object({
    url,
    prefix,
    credential_handle: credentialHandle,
    expected_schema_hash: schemaHash,
    risk_classes: z.record(z.string().min(1), ToolRisk),
    connection_id: connectionId.optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.connection_id === undefined ||
      v.credential_handle === '' ||
      v.credential_handle === `conn.${v.connection_id}`,
    {
      path: ['credential_handle'],
      message: 'credential_handle must be empty or conn.<connection_id>',
    },
  );
/** Inferred type of {@link RegisterConnectorRequest}. */
export type RegisterConnectorRequest = z.infer<typeof RegisterConnectorRequest>;

/** One tool a registered connector exposes, by id, name and latest version. */
export const ConnectorToolRef = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.number().int().positive(),
});
/** Inferred type of {@link ConnectorToolRef}. */
export type ConnectorToolRef = z.infer<typeof ConnectorToolRef>;

/** Response of the custom connector register route. */
export const RegisterConnectorResponse = z.object({
  id: z.string().min(1),
  tools: z.array(ConnectorToolRef),
});
/** Inferred type of {@link RegisterConnectorResponse}. */
export type RegisterConnectorResponse = z.infer<typeof RegisterConnectorResponse>;

/** One custom connector in the `GET /v1/connectors` list. */
export const ConnectorListItem = z.object({
  id: z.string().min(1),
  url,
  prefix,
  credential_handle: credentialHandle,
  schema_hash: schemaHash,
  tools: z.array(ConnectorToolRef),
});
/** Inferred type of {@link ConnectorListItem}. */
export type ConnectorListItem = z.infer<typeof ConnectorListItem>;

/**
 * Request body of `POST /v1/connections`: connect a remote MCP server with a pasted API key.
 * Strict. `api_key` is write-only: no response ever carries it. The key is sent to the URL's
 * host only, in `header` (default `Authorization`) as `<scheme> <key>` (default scheme `Bearer`;
 * empty sends the bare key).
 */
export const CreateConnectionRequest = z
  .object({
    name: connectionName,
    url,
    prefix,
    api_key: apiKey,
    header: header.default('Authorization'),
    scheme: scheme.default('Bearer'),
    expected_schema_hash: schemaHash,
    risk_classes: z.record(z.string().min(1), ToolRisk),
  })
  .strict();
/** Parsed type of {@link CreateConnectionRequest} (defaults applied). */
export type CreateConnectionRequest = z.infer<typeof CreateConnectionRequest>;

/** One of the caller's connections. Strict: it never carries a key or a vault reference. */
export const ConnectionItem = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    auth_kind: z.string(),
    host: z.string(),
    status: z.enum(['active', 'needs_reconnect', 'revoked']),
    mcp_server_id: z.string().min(1).nullable(),
    write_enabled: z.boolean(),
    listed_id: z.string(),
    /** Tools of the server in a pending change awaiting the user's review; 0 for a listed one. */
    pending_changes: z.number().int().nonnegative(),
    /** Of those, tools currently paused; paused tools outside a pending change are not counted. */
    paused_tools: z.number().int().nonnegative(),
    created_at: Zod3Datetime,
  })
  .strict();
/** Inferred type of {@link ConnectionItem}. */
export type ConnectionItem = z.infer<typeof ConnectionItem>;

/** One tool of a connection's pending change, compared with the approved pin. */
export const ConnectionChange = z
  .object({
    name: z.string().min(1),
    kind: z.enum(['schema_changed', 'description_changed', 'new', 'removed']),
    old_description: z.string(),
    new_description: z.string(),
    old_schema_hash: z.string(),
    new_schema_hash: z.string(),
    proposed_class: ToolRisk,
    paused: z.boolean(),
  })
  .strict();
/** Inferred type of {@link ConnectionChange}. */
export type ConnectionChange = z.infer<typeof ConnectionChange>;

/**
 * Response of `GET /v1/connections/:id/changes`: the pending change of the connection's custom
 * server. `schema_hash` is empty when nothing is pending; pass it back as `expected_schema_hash`.
 */
export const ConnectionChangesResponse = z
  .object({
    server_id: z.string().min(1),
    schema_hash: z.string(),
    changes: z.array(ConnectionChange),
  })
  .strict();
/** Inferred type of {@link ConnectionChangesResponse}. */
export type ConnectionChangesResponse = z.infer<typeof ConnectionChangesResponse>;

/**
 * Body of `POST /v1/connections/:id/changes/approve`: the hash of the change the user reviewed and
 * a risk class per tool, keyed `<mcp tool name>:<action>` or `<mcp tool name>`. Strict.
 */
export const ApproveChangesRequest = z
  .object({ expected_schema_hash: schemaHash, risk_classes: z.record(z.string().min(1), ToolRisk) })
  .strict();
/** Inferred type of {@link ApproveChangesRequest}. */
export type ApproveChangesRequest = z.infer<typeof ApproveChangesRequest>;

/** Response of `GET /v1/connections`: the caller's connections that are not revoked. */
export const ConnectionList = z.array(ConnectionItem);
/** Inferred type of {@link ConnectionList}. */
export type ConnectionList = z.infer<typeof ConnectionList>;

/** Response of `POST /v1/connections`: the new connection and the server registered with it. */
export const CreateConnectionResponse = z
  .object({ connection: ConnectionItem, server: RegisterConnectorResponse.strict() })
  .strict();
/** Inferred type of {@link CreateConnectionResponse}. */
export type CreateConnectionResponse = z.infer<typeof CreateConnectionResponse>;

/** A step of connecting or disconnecting, named in a failure body. */
export const ConnectionStep = z.enum([
  'put_api_key',
  'preview_server',
  'register_server',
  'delete_credential',
  'disconnect_server',
  'revoke_connection',
]);
/** Inferred type of {@link ConnectionStep}. */
export type ConnectionStep = z.infer<typeof ConnectionStep>;

/**
 * Error body of a connect (or a preview with `api_key`) that failed after the connection was
 * created: the step that failed and the cleanup steps (stored key removed, connection revoked)
 * that failed too.
 */
export const ConnectFailureBody = z
  .object({
    code: z.string().min(1),
    message: z.string(),
    failed_step: ConnectionStep,
    cleanup_failed: z.array(ConnectionStep),
  })
  .strict();
/** Inferred type of {@link ConnectFailureBody}. */
export type ConnectFailureBody = z.infer<typeof ConnectFailureBody>;

/** Error body of a disconnect that stopped part-way: the failed step and the steps already done. */
export const DisconnectFailureBody = z
  .object({
    code: z.string().min(1),
    message: z.string(),
    failed_step: ConnectionStep,
    completed_steps: z.array(ConnectionStep),
  })
  .strict();
/** Inferred type of {@link DisconnectFailureBody}. */
export type DisconnectFailureBody = z.infer<typeof DisconnectFailureBody>;

/** A listed connector id: a lowercase letter, then up to 63 lowercase letters, digits or `-`. */
const LISTED_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
/** An OAuth `state` as the broker issues it: base64url characters only. */
const OAUTH_STATE_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
/** An OAuth authorization code: printable ASCII without spaces. */
const OAUTH_CODE_PATTERN = /^[\x21-\x7e]{1,4096}$/;

const listedId = z.string().regex(LISTED_ID_PATTERN, 'listed_id must be a listed connector id');

/** One reviewed tool a listed connector pins. */
export const ListedConnectorTool = z.object({
  name: z.string().min(1),
  toolset: z.string(),
  risk_class: ToolRisk,
  description: z.string(),
});
/** Inferred type of {@link ListedConnectorTool}. */
export type ListedConnectorTool = z.infer<typeof ListedConnectorTool>;

/** One entry of the listed connector catalogue (`GET /v1/connectors/listed`). */
export const ListedConnectorItem = z.object({
  id: listedId,
  name: z.string().min(1),
  tool_prefix: prefix,
  endpoint: url,
  read_scopes: z.array(z.string()),
  write_scopes: z.array(z.string()),
  tools: z.array(ListedConnectorTool),
});
/** Inferred type of {@link ListedConnectorItem}. */
export type ListedConnectorItem = z.infer<typeof ListedConnectorItem>;

/** Response of `GET /v1/connectors/listed`: the reviewed connectors a user may connect. */
export const ListedConnectorList = z.array(ListedConnectorItem);
/** Inferred type of {@link ListedConnectorList}. */
export type ListedConnectorList = z.infer<typeof ListedConnectorList>;

/**
 * Request body of `POST /v1/connectors/listed/start`. Strict. Starts a read-only OAuth sign-in to
 * the listed connector, reusing the caller's active, unbound OAuth connection for it if one exists.
 */
export const StartListedRequest = z.object({ listed_id: listedId }).strict();
/** Inferred type of {@link StartListedRequest}. */
export type StartListedRequest = z.infer<typeof StartListedRequest>;

/** Response of `POST /v1/connectors/listed/start`: the provider URL and the connection signed in. */
export const StartListedResponse = z
  .object({ authorize_url: url, connection_id: connectionId })
  .strict();
/** Inferred type of {@link StartListedResponse}. */
export type StartListedResponse = z.infer<typeof StartListedResponse>;

/**
 * Request body of `POST /v1/connectors/listed/complete`: the `state` and `code` the provider
 * returned to the web app's `/oauth/callback`. Strict. Both are secrets: never logged or echoed.
 */
export const CompleteListedRequest = z
  .object({
    state: z.string().regex(OAUTH_STATE_PATTERN, 'state must be base64url'),
    code: z.string().regex(OAUTH_CODE_PATTERN, 'code must be 1-4096 printable characters'),
  })
  .strict();
/** Inferred type of {@link CompleteListedRequest}. */
export type CompleteListedRequest = z.infer<typeof CompleteListedRequest>;

/** Response of `POST /v1/connectors/listed/complete`: the connection and whether write is on. */
export const CompleteListedResponse = z
  .object({ connection_id: connectionId, write: z.boolean() })
  .strict();
/** Inferred type of {@link CompleteListedResponse}. */
export type CompleteListedResponse = z.infer<typeof CompleteListedResponse>;

/** Request body of `POST /v1/connectors/listed/enable-write`. Strict. */
export const EnableWriteRequest = z.object({ connection_id: connectionId }).strict();
/** Inferred type of {@link EnableWriteRequest}. */
export type EnableWriteRequest = z.infer<typeof EnableWriteRequest>;

/** Response of `POST /v1/connectors/listed/enable-write`: the provider URL granting write scopes. */
export const EnableWriteResponse = z.object({ authorize_url: url }).strict();
/** Inferred type of {@link EnableWriteResponse}. */
export type EnableWriteResponse = z.infer<typeof EnableWriteResponse>;
