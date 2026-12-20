import { z } from 'zod';
import { Zod3Int, zod3MaxItems } from './errors.js';

export const AGENT_DELEGATES_MAX_TARGETS = 8;

export const AGENT_DELEGATES_MAX_VERSION = 2_147_483_647;

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const AgentDelegateTarget = z.object({
  agent_id: z.string().regex(ULID),
  handle: z.string(),
});
export type AgentDelegateTarget = z.infer<typeof AgentDelegateTarget>;

export const AgentDelegatesResponse = z.object({
  agent_id: z.string().regex(ULID),
  version: z.number().int().min(1),
  can_delegate_to: z.array(AgentDelegateTarget),
});
export type AgentDelegatesResponse = z.infer<typeof AgentDelegatesResponse>;

export const PutAgentDelegatesRequest = z
  .object({
    expected_version: Zod3Int.min(1).max(AGENT_DELEGATES_MAX_VERSION),
    can_delegate_to: z
      .array(z.string().regex(ULID))
      .check(zod3MaxItems(AGENT_DELEGATES_MAX_TARGETS))
      .refine((ids) => new Set(ids).size === ids.length, { error: 'duplicate agent id' }),
  })
  .strict();
export type PutAgentDelegatesRequest = z.infer<typeof PutAgentDelegatesRequest>;
