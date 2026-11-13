import { z } from 'zod';
import { Zod3Int, zod3MaxItems } from './errors.js';

/** Most agents one agent can be allowed to delegate to. */
export const AGENT_DELEGATES_MAX_TARGETS = 8;

/** Largest `expected_version` a client may send; the version is a Postgres int4. */
export const AGENT_DELEGATES_MAX_VERSION = 2_147_483_647;

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** One agent the coordinator may delegate to. */
export const AgentDelegateTarget = z.object({
  agent_id: z.string().regex(ULID),
  handle: z.string(),
});
/** Inferred type of {@link AgentDelegateTarget}. */
export type AgentDelegateTarget = z.infer<typeof AgentDelegateTarget>;

/**
 * `GET /v1/agents/{id}/delegates` and the `PUT` response: the agent's delegation targets at its
 * active definition `version`.
 */
export const AgentDelegatesResponse = z.object({
  agent_id: z.string().regex(ULID),
  version: z.number().int().min(1),
  can_delegate_to: z.array(AgentDelegateTarget),
});
/** Inferred type of {@link AgentDelegatesResponse}. */
export type AgentDelegatesResponse = z.infer<typeof AgentDelegatesResponse>;

/**
 * Request body of `PUT /v1/agents/{id}/delegates`: the complete new target list (empty removes
 * every target). Ids must be unique, at most 8.
 */
export const PutAgentDelegatesRequest = z
  .object({
    expected_version: Zod3Int.min(1).max(AGENT_DELEGATES_MAX_VERSION),
    can_delegate_to: z
      .array(z.string().regex(ULID))
      .check(zod3MaxItems(AGENT_DELEGATES_MAX_TARGETS))
      .refine((ids) => new Set(ids).size === ids.length, { error: 'duplicate agent id' }),
  })
  .strict();
/** Inferred type of {@link PutAgentDelegatesRequest}. */
export type PutAgentDelegatesRequest = z.infer<typeof PutAgentDelegatesRequest>;
