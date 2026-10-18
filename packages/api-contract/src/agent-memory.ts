import { z } from 'zod';

/** Kinds a memory can have; mirrors the CHECK constraint on `memory.memory_item.kind`. */
export const AGENT_MEMORY_KINDS = [
  'profile',
  'preference',
  'fact',
  'goal',
  'experience',
  'project',
] as const;

/** Longest memory content accepted, in characters. */
export const AGENT_MEMORY_MAX_CONTENT_CHARS = 2000;

/** Most private memories one agent can hold. */
export const AGENT_MEMORY_MAX_ITEMS = 200;

/** Largest page a client may request. */
export const AGENT_MEMORY_MAX_PAGE_SIZE = 100;

/** Largest `expected_version` a client may send; the version is a Postgres int4. */
export const AGENT_MEMORY_MAX_VERSION = 2_147_483_647;

/** Kind of a memory. */
export const AgentMemoryKind = z.enum(AGENT_MEMORY_KINDS);
/** Inferred type of {@link AgentMemoryKind}. */
export type AgentMemoryKind = z.infer<typeof AgentMemoryKind>;

/** Content of a memory: non-blank, bounded, no NUL. It is plain text and is never rewritten. */
const content = z
  .string()
  .max(AGENT_MEMORY_MAX_CONTENT_CHARS)
  .refine((v) => v.trim() !== '', { message: 'content must not be blank' })
  .refine((v) => !v.includes('\u0000'), { message: 'content must not contain NUL' });

/**
 * One private memory of an agent as the memory endpoints return it. `trust` is `untrusted` for
 * a memory the agent wrote itself and `trusted` for one a user wrote; `source` names the writer.
 */
export const AgentMemory = z.object({
  id: z.string().min(1),
  kind: AgentMemoryKind,
  content: z.string(),
  trust: z.enum(['trusted', 'untrusted']),
  source: z.string(),
  /** Optimistic-concurrency version; starts at 1 and grows with every edit. */
  version: z.number().int().min(1).max(AGENT_MEMORY_MAX_VERSION),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
});
/** Inferred type of {@link AgentMemory}. */
export type AgentMemory = z.infer<typeof AgentMemory>;

/** `GET /v1/agents/{id}/memories`: one page, newest `updated_at` first. */
export const ListAgentMemoriesResponse = z.object({
  items: z.array(AgentMemory),
  /** Pass as `page_token` for the next page; absent on the last page. */
  nextPageToken: z.string().min(1).optional(),
});
/** Inferred type of {@link ListAgentMemoriesResponse}. */
export type ListAgentMemoriesResponse = z.infer<typeof ListAgentMemoriesResponse>;

/** Body of `POST /v1/agents/{id}/memories`. */
export const CreateAgentMemory = z.object({ kind: AgentMemoryKind, content }).strict();
/** Inferred type of {@link CreateAgentMemory}. */
export type CreateAgentMemory = z.infer<typeof CreateAgentMemory>;

/** Body of `PATCH /v1/agents/{id}/memories/{memoryId}`; at least one of `kind` and `content`. */
export const PatchAgentMemory = z
  .object({
    /** The `version` the client saw; a stale one is refused with 409. */
    expected_version: z
      .number()
      .int()
      .min(1)
      .max(AGENT_MEMORY_MAX_VERSION - 1),
    kind: AgentMemoryKind.optional(),
    content: content.optional(),
  })
  .strict()
  .refine((v) => v.kind !== undefined || v.content !== undefined, {
    message: 'nothing to update',
  });
/** Inferred type of {@link PatchAgentMemory}. */
export type PatchAgentMemory = z.infer<typeof PatchAgentMemory>;

const errorBase = z.object({ message: z.string() });

/** 400 body: a malformed id, query or body. */
export const AgentMemoryInvalidBody = errorBase
  .extend({ code: z.enum(['invalid_body', 'invalid_id']) })
  .passthrough();

/** 404 body: the agent or the memory does not exist (or is not the caller's). */
export const AgentMemoryNotFoundBody = errorBase
  .extend({ code: z.literal('not_found') })
  .passthrough();

/** 409 body: the expected version was stale; carries the current memory. */
export const AgentMemoryConflictBody = errorBase
  .extend({ code: z.literal('version_conflict'), memory: AgentMemory })
  .passthrough();

/** 409 body: the agent already holds the maximum number of memories. */
export const AgentMemoryLimitBody = errorBase
  .extend({ code: z.literal('memory_limit_reached') })
  .passthrough();

/** 503 body: memory is not configured or its service is unreachable. */
export const AgentMemoryUnavailableBody = errorBase
  .extend({ code: z.literal('memory_unavailable') })
  .passthrough();
