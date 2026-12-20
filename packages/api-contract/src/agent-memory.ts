import { z } from 'zod';
import { Zod3Int } from './errors.js';

export const AGENT_MEMORY_KINDS = [
  'profile',
  'preference',
  'fact',
  'goal',
  'experience',
  'project',
] as const;

export const AGENT_MEMORY_MAX_CONTENT_CHARS = 2000;

export const AGENT_MEMORY_MAX_ITEMS = 200;

export const AGENT_MEMORY_MAX_PAGE_SIZE = 100;

export const AGENT_MEMORY_MAX_VERSION = 2_147_483_647;

export const AgentMemoryKind = z.enum(AGENT_MEMORY_KINDS);
export type AgentMemoryKind = z.infer<typeof AgentMemoryKind>;

const content = z
  .string()
  .max(AGENT_MEMORY_MAX_CONTENT_CHARS)
  .refine((v) => v.trim() !== '', { error: 'content must not be blank' })
  .refine((v) => !v.includes('\u0000'), { error: 'content must not contain NUL' });

export const AgentMemory = z.object({
  id: z.string().min(1),
  kind: AgentMemoryKind,
  content: z.string(),
  trust: z.enum(['trusted', 'untrusted']),
  source: z.string(),
  version: z.number().int().min(1).max(AGENT_MEMORY_MAX_VERSION),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
});
export type AgentMemory = z.infer<typeof AgentMemory>;

export const ListAgentMemoriesResponse = z.object({
  items: z.array(AgentMemory),
  nextPageToken: z.string().min(1).optional(),
});
export type ListAgentMemoriesResponse = z.infer<typeof ListAgentMemoriesResponse>;

export const CreateAgentMemory = z.object({ kind: AgentMemoryKind, content }).strict();
export type CreateAgentMemory = z.infer<typeof CreateAgentMemory>;

export const PatchAgentMemory = z
  .object({
    expected_version: Zod3Int.min(1).max(AGENT_MEMORY_MAX_VERSION - 1),
    kind: AgentMemoryKind.optional(),
    content: content.optional(),
  })
  .strict()
  .refine((v) => v.kind !== undefined || v.content !== undefined, {
    error: 'nothing to update',
  });
export type PatchAgentMemory = z.infer<typeof PatchAgentMemory>;

const errorBase = z.object({ message: z.string() });

export const AgentMemoryInvalidBody = errorBase
  .extend({ code: z.enum(['invalid_body', 'invalid_id']) })
  .passthrough();

export const AgentMemoryNotFoundBody = errorBase
  .extend({ code: z.literal('not_found') })
  .passthrough();

export const AgentMemoryConflictBody = errorBase
  .extend({ code: z.literal('version_conflict'), memory: AgentMemory })
  .passthrough();

export const AgentMemoryLimitBody = errorBase
  .extend({ code: z.literal('memory_limit_reached') })
  .passthrough();

export const AgentMemoryUnavailableBody = errorBase
  .extend({ code: z.literal('memory_unavailable') })
  .passthrough();
