import {
  ForkThread,
  ForkThreadResponse,
  PatchThread,
  ThreadContextUsage,
  ThreadDecision,
  ThreadState,
} from '@magnet/api-contract';
import { z } from 'zod';
import { ApiError, send, type ApiConfig } from '../api';

const HTTP_CONFLICT = 409;

const ReadDecisions = z.object({
  decisions: z.array(ThreadDecision.extend({ tainted: z.boolean().catch(true) })),
});
type ReadDecisions = z.infer<typeof ReadDecisions>;

export const CompactAccepted = z.object({
  threadId: z.string().min(1),
  agentId: z.string().min(1).nullable(),
});
export type CompactAccepted = z.infer<typeof CompactAccepted>;

export class ThreadStateConflictError extends Error {
  readonly state: ThreadState;

  constructor(state: ThreadState) {
    super('thread state version conflict');
    this.name = 'ThreadStateConflictError';
    this.state = state;
  }
}

const StaleThreadState = z.object({ code: z.literal('version_conflict'), state: ThreadState });

export interface ThreadsApi {
  getThreadState(threadId: string): Promise<ThreadState>;
  patchThread(threadId: string, patch: PatchThread): Promise<ThreadState>;
  forkThread(threadId: string, input: ForkThread): Promise<ForkThreadResponse>;
  compactThread(threadId: string, agentId?: string): Promise<CompactAccepted>;
  getThreadContext(threadId: string): Promise<ThreadContextUsage>;
  getThreadDecisions(threadId: string): Promise<ReadDecisions>;
}

function asStateConflict(err: unknown): unknown {
  if (!(err instanceof ApiError) || err.status !== HTTP_CONFLICT) return err;
  const stale = StaleThreadState.safeParse(err.body);
  return stale.success ? new ThreadStateConflictError(stale.data.state) : err;
}

function threadUrl(config: ApiConfig, threadId: string, suffix = ''): string {
  return `${config.apiUrl}/v1/threads/${encodeURIComponent(threadId)}${suffix}`;
}

async function patchState(
  config: ApiConfig,
  threadId: string,
  patch: PatchThread,
): Promise<ThreadState> {
  const body = PatchThread.parse(patch);
  try {
    const url = threadUrl(config, threadId);
    return ThreadState.parse(await send<unknown>(config, url, body, 'PATCH'));
  } catch (err) {
    throw asStateConflict(err);
  }
}

export function threadsApi(config: ApiConfig): ThreadsApi {
  return {
    getThreadState: async (threadId) =>
      ThreadState.parse(await send<unknown>(config, threadUrl(config, threadId, '/state'))),
    patchThread: (threadId, patch) => patchState(config, threadId, patch),
    forkThread: async (threadId, input) =>
      ForkThreadResponse.parse(
        await send<unknown>(config, threadUrl(config, threadId, ':fork'), ForkThread.parse(input)),
      ),
    compactThread: async (threadId, agentId) =>
      CompactAccepted.parse(
        await send<unknown>(
          config,
          threadUrl(config, threadId, ':compact'),
          agentId === undefined ? {} : { agentId },
        ),
      ),
    getThreadContext: async (threadId) =>
      ThreadContextUsage.parse(
        await send<unknown>(config, threadUrl(config, threadId, '/context')),
      ),
    getThreadDecisions: async (threadId) =>
      ReadDecisions.parse(await send<unknown>(config, threadUrl(config, threadId, '/decisions'))),
  };
}
