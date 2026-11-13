import { z } from 'zod';
import { AGENT_TOOLS_MAX_ACTIONS } from './agent-tools.js';
import { zod3MaxItems } from './errors.js';

/** Most actions one permission change can list; matches the registry cap. */
const MAX_ACTIONS = AGENT_TOOLS_MAX_ACTIONS;

/** What an agent may do with one tool action. */
export const ToolPermissionLevel = z.enum(['allow', 'ask', 'deny']);
/** Inferred type of {@link ToolPermissionLevel}. */
export type ToolPermissionLevel = z.infer<typeof ToolPermissionLevel>;

/** One action of a tool with its level and risk class (`unknown` when the catalogue has none). */
export const ToolActionPermission = z.object({
  action: z.string().min(1),
  level: ToolPermissionLevel,
  riskClass: z.string(),
});
/** Inferred type of {@link ToolActionPermission}. */
export type ToolActionPermission = z.infer<typeof ToolActionPermission>;

/** `GET|PUT /v1/agents/{id}/tools/{toolId}/permissions` response: every allowlisted action. */
export const ToolPermissionsResponse = z.object({
  toolId: z.string(),
  actions: z.array(ToolActionPermission),
});
/** Inferred type of {@link ToolPermissionsResponse}. */
export type ToolPermissionsResponse = z.infer<typeof ToolPermissionsResponse>;

/** One level change in a PUT body. */
export const ToolActionPermissionChange = z.object({
  action: z.string().min(1),
  level: ToolPermissionLevel,
});
/** Inferred type of {@link ToolActionPermissionChange}. */
export type ToolActionPermissionChange = z.infer<typeof ToolActionPermissionChange>;

/** Request body of `PUT /v1/agents/{id}/tools/{toolId}/permissions`; unlisted actions are unchanged. */
export const PutToolPermissionsRequest = z
  .object({
    actions: z.array(ToolActionPermissionChange).min(1).check(zod3MaxItems(MAX_ACTIONS)),
  })
  .strict();
/** Inferred type of {@link PutToolPermissionsRequest}. */
export type PutToolPermissionsRequest = z.infer<typeof PutToolPermissionsRequest>;
