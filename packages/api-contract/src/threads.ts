import { z } from 'zod';
import { Zod3DatetimeOffset, Zod3Int } from './errors.js';

/** Default page size of GET /v1/agents/{id}/threads. */
export const AGENT_THREADS_DEFAULT_LIMIT = 20;
/** Largest page size GET /v1/agents/{id}/threads accepts. */
export const AGENT_THREADS_MAX_LIMIT = 100;

/** Longest thread title and goal (mirror the runtime.thread_state CHECKs). */
const THREAD_TITLE_MAX = 120;
const THREAD_GOAL_MAX = 2000;
/** Largest thread state version: the column is a Postgres int4. */
const THREAD_VERSION_MAX = 2_147_483_647;

const id = z.string().min(1);
/** Postgres text cannot hold NUL. */
const noNul = (v: string): boolean => !v.includes('\u0000');
const title = z
  .string()
  .min(1)
  .max(THREAD_TITLE_MAX)
  .refine(noNul, { error: 'title must not contain NUL' });
const goal = z
  .string()
  .min(1)
  .max(THREAD_GOAL_MAX)
  .refine(noNul, { error: 'goal must not contain NUL' });
/** A thread state version; 0 stands for a thread with no stored state. */
const version = Zod3Int.min(0).max(THREAD_VERSION_MAX);

/**
 * One 1:1 thread between the caller and an agent, as GET /v1/agents/{id}/threads returns it.
 * `last_event_id` is the id of the newest message the caller sent in the thread; threads are
 * ordered by it, newest first.
 */
export const AgentThread = z.object({
  thread_id: z.string().min(1),
  last_event_id: z.string().min(1),
  last_activity_at: Zod3DatetimeOffset,
  title: z.string().optional(),
  preview: z.string().optional(),
  archived: z.boolean().optional(),
});
/** Inferred type of {@link AgentThread}. */
export type AgentThread = z.infer<typeof AgentThread>;

/**
 * Response of GET /v1/agents/{id}/threads?limit=: the caller's 1:1 threads with that agent, most
 * recent activity first. Room threads are never listed. Empty when the caller has no thread with
 * the agent (or the agent is not theirs).
 */
export const AgentThreadList = z.object({ threads: z.array(AgentThread) });
/** Inferred type of {@link AgentThreadList}. */
export type AgentThreadList = z.infer<typeof AgentThreadList>;

/** Response of GET /v1/threads/{id}/state: the user-set and fork state of one thread. */
export const ThreadState = z.object({
  thread_id: id,
  agent_id: id.nullable(),
  title: title.nullable(),
  archived_at: Zod3DatetimeOffset.nullable(),
  goal: goal.nullable(),
  parent_thread_id: id.nullable(),
  parent_cutoff_at: Zod3DatetimeOffset.nullable(),
  version,
});
/** Inferred type of {@link ThreadState}. */
export type ThreadState = z.infer<typeof ThreadState>;

/** Body of PATCH /v1/threads/{id}; absent fields are unchanged, a null goal clears it. Strict. */
export const PatchThread = z
  .object({
    title: title.optional(),
    archived: z.boolean().optional(),
    goal: goal.nullable().optional(),
    expected_version: version,
  })
  .strict();
/** Inferred type of {@link PatchThread}. */
export type PatchThread = z.infer<typeof PatchThread>;

/** Body of POST /v1/threads/{id}:fork: fork at a message, keeping it and what came before. Strict. */
export const ForkThread = z.object({ agentId: id, atMessageId: id }).strict();
/** Inferred type of {@link ForkThread}. */
export type ForkThread = z.infer<typeof ForkThread>;

/** Response of POST /v1/threads/{id}:fork: the new thread. */
export const ForkThreadResponse = z.object({ threadId: id });
/** Inferred type of {@link ForkThreadResponse}. */
export type ForkThreadResponse = z.infer<typeof ForkThreadResponse>;

/**
 * Response of GET /v1/threads/{id}/context: context window use at the thread's newest model call.
 * `model` and `at` are null when the thread has no model call; `estimated` is true when the
 * context window is an assumed value.
 */
export const ThreadContextUsage = z.object({
  inputTokens: Zod3Int.min(0),
  contextWindow: Zod3Int.min(1),
  model: id.nullable(),
  at: Zod3DatetimeOffset.nullable(),
  estimated: z.boolean(),
});
/** Inferred type of {@link ThreadContextUsage}. */
export type ThreadContextUsage = z.infer<typeof ThreadContextUsage>;
