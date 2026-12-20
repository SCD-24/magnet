import { z } from 'zod';
import { AGENT_TOOLS_MAX_ACTIONS } from './agent-tools.js';
import { zod3MaxItems } from './errors.js';

const MAX_ACTIONS = AGENT_TOOLS_MAX_ACTIONS;

export const ToolPermissionLevel = z.enum(['allow', 'ask', 'deny']);
export type ToolPermissionLevel = z.infer<typeof ToolPermissionLevel>;

export const ToolActionPermission = z.object({
  action: z.string().min(1),
  level: ToolPermissionLevel,
  riskClass: z.string(),
});
export type ToolActionPermission = z.infer<typeof ToolActionPermission>;

export const ToolPermissionsResponse = z.object({
  toolId: z.string(),
  actions: z.array(ToolActionPermission),
});
export type ToolPermissionsResponse = z.infer<typeof ToolPermissionsResponse>;

export const ToolActionPermissionChange = z.object({
  action: z.string().min(1),
  level: ToolPermissionLevel,
});
export type ToolActionPermissionChange = z.infer<typeof ToolActionPermissionChange>;

export const PutToolPermissionsRequest = z
  .object({
    actions: z.array(ToolActionPermissionChange).min(1).check(zod3MaxItems(MAX_ACTIONS)),
  })
  .strict();
export type PutToolPermissionsRequest = z.infer<typeof PutToolPermissionsRequest>;
