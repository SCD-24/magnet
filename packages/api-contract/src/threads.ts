import { z } from 'zod';
import { Zod3DatetimeOffset, Zod3Int, zod3MaxItems } from './errors.js';

export const AGENT_THREADS_DEFAULT_LIMIT = 20;
export const AGENT_THREADS_MAX_LIMIT = 100;

const THREAD_TITLE_MAX = 120;
const THREAD_GOAL_MAX = 2000;
const THREAD_VERSION_MAX = 2_147_483_647;

const id = z.string().min(1);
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
const version = Zod3Int.min(0).max(THREAD_VERSION_MAX);

export const AgentThread = z.object({
  thread_id: z.string().min(1),
  last_event_id: z.string().min(1),
  last_activity_at: Zod3DatetimeOffset,
  title: z.string().optional(),
  preview: z.string().optional(),
  archived: z.boolean().optional(),
});
export type AgentThread = z.infer<typeof AgentThread>;

export const AgentThreadList = z.object({ threads: z.array(AgentThread) });
export type AgentThreadList = z.infer<typeof AgentThreadList>;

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
export type ThreadState = z.infer<typeof ThreadState>;

export const PatchThread = z
  .object({
    title: title.optional(),
    archived: z.boolean().optional(),
    goal: goal.nullable().optional(),
    expected_version: version,
  })
  .strict();
export type PatchThread = z.infer<typeof PatchThread>;

export const ForkThread = z.object({ agentId: id, atMessageId: id }).strict();
export type ForkThread = z.infer<typeof ForkThread>;

export const ForkThreadResponse = z.object({ threadId: id });
export type ForkThreadResponse = z.infer<typeof ForkThreadResponse>;

export const ThreadContextUsage = z.object({
  inputTokens: Zod3Int.min(0),
  contextWindow: Zod3Int.min(1),
  model: id.nullable(),
  at: Zod3DatetimeOffset.nullable(),
  estimated: z.boolean(),
});
export type ThreadContextUsage = z.infer<typeof ThreadContextUsage>;

export const THREAD_DECISIONS_MAX = 50;

export const ThreadDecision = z.object({
  id,
  text: z.string().min(1),
  source: z.enum(['agent', 'user']),
  agentId: id.nullable(),
  createdAt: Zod3DatetimeOffset,
  tainted: z.boolean(),
});
export type ThreadDecision = z.infer<typeof ThreadDecision>;

export const ThreadDecisions = z.object({
  decisions: z.array(ThreadDecision).check(zod3MaxItems(THREAD_DECISIONS_MAX)),
});
export type ThreadDecisions = z.infer<typeof ThreadDecisions>;
