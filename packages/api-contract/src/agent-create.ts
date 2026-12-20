import { z } from 'zod';
import { AgentTemplateKey } from './agent-templates.js';
import { SetAgentModelFields } from './model-selection.js';
import { isReservedHandle } from './reserved-handles.js';

export const AgentRole = z.enum(['coordinator', 'dev', 'design', 'qa', 'pm', 'custom']);
export type AgentRole = z.infer<typeof AgentRole>;

const HANDLE_PATTERN = /^@?[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;
const TITLE_MAX = 80;

export const HandleInput = z
  .string()
  .refine((value) => HANDLE_PATTERN.test(value.toLowerCase()), { error: 'invalid handle' })
  .refine((value) => !isReservedHandle(value), { error: 'reserved handle' })
  .transform((value) => {
    const lower = value.toLowerCase();
    return lower.startsWith('@') ? lower : `@${lower}`;
  });
export type HandleInput = z.infer<typeof HandleInput>;

export const CreateAgentRequest = z
  .object({
    handle: HandleInput,
    title: z.string().min(1).max(TITLE_MAX).optional(),
    role: AgentRole.optional(),
    template: AgentTemplateKey.optional(),
    provider: z.string().optional(),
    model: SetAgentModelFields.shape.model.optional(),
  })
  .strict()
  .refine((body) => (body.role === undefined) !== (body.template === undefined), {
    error: 'give exactly one of role and template',
    path: ['role'],
  });
export type CreateAgentRequest = z.infer<typeof CreateAgentRequest>;
