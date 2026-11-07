import { z } from 'zod';
import { AgentToolGrant } from './agent-tools.js';

/**
 * Request body of `PUT /v1/agents/{id}/connections/{connId}`. Strict. `write` (default false)
 * also grants the connection's write tools; without it only the read tools are granted.
 */
export const PutAgentConnectionRequest = z.object({ write: z.boolean().optional() }).strict();
/** Inferred type of {@link PutAgentConnectionRequest}. */
export type PutAgentConnectionRequest = z.infer<typeof PutAgentConnectionRequest>;

/**
 * Response of `PUT /v1/agents/{id}/connections/{connId}`: the tools now granted from the
 * connection and the ids of the same-app connections whose tools it replaced.
 */
export const PutAgentConnectionResponse = z.object({
  agent_id: z.string().min(1),
  connection_id: z.string().min(1),
  write: z.boolean(),
  version: z.number().int().min(1),
  tools: z.array(AgentToolGrant),
  replaced_connection_ids: z.array(z.string()),
});
/** Inferred type of {@link PutAgentConnectionResponse}. */
export type PutAgentConnectionResponse = z.infer<typeof PutAgentConnectionResponse>;
