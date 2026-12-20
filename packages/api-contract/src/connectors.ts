import { z } from 'zod';
import { Zod3Datetime, Zod3Url } from './errors.js';
import { ToolRisk } from './tool-catalog.js';
import { isBlockedHeaderName } from './secrets.js';

const PREFIX_PATTERN = /^[a-z][a-z0-9_]{0,23}$/;
const CREDENTIAL_HANDLE_PATTERN = /^(user\.\S+|conn\.[0-7][0-9A-HJKMNP-TV-Z]{25})?$/;
const SCHEMA_HASH_PATTERN = /^[0-9a-f]+$/i;
const MAX_CONNECTION_NAME_CHARS = 128;
const HEADER_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const SCHEME_PATTERN = /^[A-Za-z]{0,32}$/;
const API_KEY_PATTERN = /^[\x21-\x7e]{1,4096}$/;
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

export const ConnectorLintFinding = z.object({
  code: z.string().min(1),
  message: z.string(),
});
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
const KEY_ONLY_FIELDS = ['name', 'header', 'scheme'] as const;

function checkPreviewKey(v: z.infer<typeof previewFields>, ctx: z.RefinementCtx): void {
  const issue = (field: string, message: string) =>
    ctx.addIssue({ code: 'custom', path: [field], message });
  if (v.api_key === undefined) {
    for (const k of KEY_ONLY_FIELDS) if (v[k] !== undefined) issue(k, `${k} needs api_key`);
  } else if ((v.credential_handle ?? '') !== '') {
    issue('credential_handle', 'credential_handle and api_key are exclusive');
  }
}

export const PreviewConnectorRequest = previewFields.superRefine(checkPreviewKey);
export type PreviewConnectorRequest = z.infer<typeof PreviewConnectorRequest>;

export const ConnectorPreviewTool = z.object({
  name: z.string().min(1),
  description: z.string(),
  input_schema: z.record(z.string(), z.unknown()),
  lint_findings: z.array(z.string()),
  annotations: z.record(z.string(), z.unknown()),
  proposed_class: ToolRisk,
});
export type ConnectorPreviewTool = z.infer<typeof ConnectorPreviewTool>;

export const PreviewConnectorResponse = z.object({
  tools: z.array(ConnectorPreviewTool),
  schema_hash: schemaHash,
  connection_id: connectionId.optional(),
});
export type PreviewConnectorResponse = z.infer<typeof PreviewConnectorResponse>;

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
export type RegisterConnectorRequest = z.infer<typeof RegisterConnectorRequest>;

export const ConnectorToolRef = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.number().int().positive(),
});
export type ConnectorToolRef = z.infer<typeof ConnectorToolRef>;

export const RegisterConnectorResponse = z.object({
  id: z.string().min(1),
  tools: z.array(ConnectorToolRef),
});
export type RegisterConnectorResponse = z.infer<typeof RegisterConnectorResponse>;

export const ConnectorListItem = z.object({
  id: z.string().min(1),
  url,
  prefix,
  credential_handle: credentialHandle,
  schema_hash: schemaHash,
  tools: z.array(ConnectorToolRef),
});
export type ConnectorListItem = z.infer<typeof ConnectorListItem>;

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
export type CreateConnectionRequest = z.infer<typeof CreateConnectionRequest>;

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
    pending_changes: z.number().int().nonnegative(),
    paused_tools: z.number().int().nonnegative(),
    created_at: Zod3Datetime,
  })
  .strict();
export type ConnectionItem = z.infer<typeof ConnectionItem>;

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
export type ConnectionChange = z.infer<typeof ConnectionChange>;

export const ConnectionChangesResponse = z
  .object({
    server_id: z.string().min(1),
    schema_hash: z.string(),
    changes: z.array(ConnectionChange),
  })
  .strict();
export type ConnectionChangesResponse = z.infer<typeof ConnectionChangesResponse>;

export const ApproveChangesRequest = z
  .object({ expected_schema_hash: schemaHash, risk_classes: z.record(z.string().min(1), ToolRisk) })
  .strict();
export type ApproveChangesRequest = z.infer<typeof ApproveChangesRequest>;

export const ConnectionList = z.array(ConnectionItem);
export type ConnectionList = z.infer<typeof ConnectionList>;

export const CreateConnectionResponse = z
  .object({ connection: ConnectionItem, server: RegisterConnectorResponse.strict() })
  .strict();
export type CreateConnectionResponse = z.infer<typeof CreateConnectionResponse>;

export const ConnectionStep = z.enum([
  'put_api_key',
  'preview_server',
  'register_server',
  'delete_credential',
  'disconnect_server',
  'revoke_connection',
]);
export type ConnectionStep = z.infer<typeof ConnectionStep>;

export const ConnectFailureBody = z
  .object({
    code: z.string().min(1),
    message: z.string(),
    failed_step: ConnectionStep,
    cleanup_failed: z.array(ConnectionStep),
  })
  .strict();
export type ConnectFailureBody = z.infer<typeof ConnectFailureBody>;

export const DisconnectFailureBody = z
  .object({
    code: z.string().min(1),
    message: z.string(),
    failed_step: ConnectionStep,
    completed_steps: z.array(ConnectionStep),
  })
  .strict();
export type DisconnectFailureBody = z.infer<typeof DisconnectFailureBody>;

const LISTED_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const OAUTH_STATE_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const OAUTH_CODE_PATTERN = /^[\x21-\x7e]{1,4096}$/;

const listedId = z.string().regex(LISTED_ID_PATTERN, 'listed_id must be a listed connector id');

export const ListedConnectorTool = z.object({
  name: z.string().min(1),
  toolset: z.string(),
  risk_class: ToolRisk,
  description: z.string(),
});
export type ListedConnectorTool = z.infer<typeof ListedConnectorTool>;

export const ListedConnectorItem = z.object({
  id: listedId,
  name: z.string().min(1),
  tool_prefix: prefix,
  endpoint: url,
  read_scopes: z.array(z.string()),
  write_scopes: z.array(z.string()),
  tools: z.array(ListedConnectorTool),
});
export type ListedConnectorItem = z.infer<typeof ListedConnectorItem>;

export const ListedConnectorList = z.array(ListedConnectorItem);
export type ListedConnectorList = z.infer<typeof ListedConnectorList>;

export const StartListedRequest = z.object({ listed_id: listedId }).strict();
export type StartListedRequest = z.infer<typeof StartListedRequest>;

export const StartListedResponse = z
  .object({ authorize_url: url, connection_id: connectionId })
  .strict();
export type StartListedResponse = z.infer<typeof StartListedResponse>;

export const CompleteListedRequest = z
  .object({
    state: z.string().regex(OAUTH_STATE_PATTERN, 'state must be base64url'),
    code: z.string().regex(OAUTH_CODE_PATTERN, 'code must be 1-4096 printable characters'),
  })
  .strict();
export type CompleteListedRequest = z.infer<typeof CompleteListedRequest>;

export const CompleteListedResponse = z
  .object({ connection_id: connectionId, write: z.boolean() })
  .strict();
export type CompleteListedResponse = z.infer<typeof CompleteListedResponse>;

export const EnableWriteRequest = z.object({ connection_id: connectionId }).strict();
export type EnableWriteRequest = z.infer<typeof EnableWriteRequest>;

export const EnableWriteResponse = z.object({ authorize_url: url }).strict();
export type EnableWriteResponse = z.infer<typeof EnableWriteResponse>;
