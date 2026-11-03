import { z } from 'zod';
import { AgentTemplateKey } from './agent-templates.js';
import { SetAgentModelFields } from './model-selection.js';
import { isReservedHandle } from './reserved-handles.js';

/** Role templates a new agent can start from; `custom` uses the registry's default instructions. */
export const AgentRole = z.enum(['coordinator', 'dev', 'design', 'qa', 'pm', 'custom']);
/** Inferred type of {@link AgentRole}. */
export type AgentRole = z.infer<typeof AgentRole>;

/** Handle body: optional `@`, then 3-32 lowercase letters, digits or hyphens (no edge hyphens). */
const HANDLE_PATTERN = /^@?[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;
const TITLE_MAX = 80;

/**
 * Handle as a client sends it. Uppercase is accepted and lowercased; a leading `@` is optional.
 * The parsed value is the registry form `@<handle>`, so this rule is a strict subset of the
 * registry's `^@[a-z0-9](?:[a-z0-9-]{1,37}[a-z0-9])$`. A bad format fails with a custom issue.
 * Reserved handles (`@here`, `@everyone`, `@all`, any case) fail with a custom issue too.
 */
export const HandleInput = z
  .string()
  .refine((value) => HANDLE_PATTERN.test(value.toLowerCase()), { message: 'invalid handle' })
  .refine((value) => !isReservedHandle(value), { message: 'reserved handle' })
  .transform((value) => {
    const lower = value.toLowerCase();
    return lower.startsWith('@') ? lower : `@${lower}`;
  });
/** Parsed (normalized, `@`-prefixed) type of {@link HandleInput}. */
export type HandleInput = z.infer<typeof HandleInput>;

/**
 * Request body for POST /v1/agents. Strict: an owner or user id in the body is rejected.
 * Exactly one of `role` and `template` picks the starting definition: a role names the built-in
 * template of the same key (`custom` is a blank start); `template` is any built-in or custom
 * template key of the caller. `provider` and `model` go together; when both are omitted the server
 * picks the caller's COORDINATOR default model. `title` (1-80 characters) defaults to the handle.
 */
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
    message: 'give exactly one of role and template',
    path: ['role'],
  });
/** Parsed type of {@link CreateAgentRequest} (handle already normalized). */
export type CreateAgentRequest = z.infer<typeof CreateAgentRequest>;
