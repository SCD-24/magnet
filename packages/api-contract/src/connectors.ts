import { z } from 'zod';
import { ToolRisk } from './tool-catalog.js';

/** A custom connector prefix: a lowercase letter, then up to 23 lowercase letters, digits or `_`. */
const PREFIX_PATTERN = /^[a-z][a-z0-9_]{0,23}$/;
/** A credential handle is empty (no credential) or a `user.` token with a name after the dot. */
const CREDENTIAL_HANDLE_PATTERN = /^(user\.\S+)?$/;
/** A schema hash is hex digits only. */
const SCHEMA_HASH_PATTERN = /^[0-9a-f]+$/i;

const url = z
  .string()
  .url()
  .refine((value) => value.startsWith('https://'), { message: 'url must be https' });
const prefix = z.string().regex(PREFIX_PATTERN, 'prefix must match ^[a-z][a-z0-9_]{0,23}$');
const credentialHandle = z
  .string()
  .regex(CREDENTIAL_HANDLE_PATTERN, 'credential_handle must be empty or a user.<name> token');
const schemaHash = z.string().regex(SCHEMA_HASH_PATTERN, 'schema hash must be hex digits');

/** One lint finding on a tool the connector exposes. */
export const ConnectorLintFinding = z.object({
  code: z.string().min(1),
  message: z.string(),
});
/** Inferred type of {@link ConnectorLintFinding}. */
export type ConnectorLintFinding = z.infer<typeof ConnectorLintFinding>;

/** Request body of the custom connector preview route. Strict. */
export const PreviewConnectorRequest = z
  .object({
    url,
    credential_handle: credentialHandle.optional(),
  })
  .strict();
/** Inferred type of {@link PreviewConnectorRequest}. */
export type PreviewConnectorRequest = z.infer<typeof PreviewConnectorRequest>;

/** One tool a preview lists. `annotations` is an untrusted hint from the server, never a risk decision. */
export const ConnectorPreviewTool = z.object({
  name: z.string().min(1),
  description: z.string(),
  input_schema: z.record(z.unknown()),
  lint_findings: z.array(z.string()),
  annotations: z.record(z.unknown()),
  proposed_class: ToolRisk,
});
/** Inferred type of {@link ConnectorPreviewTool}. */
export type ConnectorPreviewTool = z.infer<typeof ConnectorPreviewTool>;

/** Response of the custom connector preview route. */
export const PreviewConnectorResponse = z.object({
  tools: z.array(ConnectorPreviewTool),
  schema_hash: schemaHash,
});
/** Inferred type of {@link PreviewConnectorResponse}. */
export type PreviewConnectorResponse = z.infer<typeof PreviewConnectorResponse>;

/** Request body of the custom connector register route. Strict. */
export const RegisterConnectorRequest = z
  .object({
    url,
    prefix,
    credential_handle: credentialHandle,
    expected_schema_hash: schemaHash,
    risk_classes: z.record(z.string().min(1), ToolRisk),
  })
  .strict();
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
