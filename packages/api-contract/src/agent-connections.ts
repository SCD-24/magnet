import { z } from 'zod';
import { AgentToolGrant } from './agent-tools.js';

export const PutAgentConnectionRequest = z.object({ write: z.boolean().optional() }).strict();
export type PutAgentConnectionRequest = z.infer<typeof PutAgentConnectionRequest>;

export const PutAgentConnectionResponse = z.object({
  agent_id: z.string().min(1),
  connection_id: z.string().min(1),
  write: z.boolean(),
  version: z.number().int().min(1),
  tools: z.array(AgentToolGrant),
  replaced_connection_ids: z.array(z.string()),
});
export type PutAgentConnectionResponse = z.infer<typeof PutAgentConnectionResponse>;
