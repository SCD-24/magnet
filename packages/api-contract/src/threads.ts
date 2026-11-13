import { z } from 'zod';
import { Zod3DatetimeOffset } from './errors.js';

/** Default page size of GET /v1/agents/{id}/threads. */
export const AGENT_THREADS_DEFAULT_LIMIT = 20;
/** Largest page size GET /v1/agents/{id}/threads accepts. */
export const AGENT_THREADS_MAX_LIMIT = 100;

/**
 * One 1:1 thread between the caller and an agent, as GET /v1/agents/{id}/threads returns it.
 * `last_event_id` is the id of the newest message the caller sent in the thread; threads are
 * ordered by it, newest first.
 */
export const AgentThread = z.object({
  thread_id: z.string().min(1),
  last_event_id: z.string().min(1),
  last_activity_at: Zod3DatetimeOffset,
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
