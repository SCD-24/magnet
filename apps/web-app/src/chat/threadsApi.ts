import {
  ForkThread,
  ForkThreadResponse,
  PatchThread,
  ThreadContextUsage,
  ThreadState,
} from '@magnet/api-contract';
import { z } from 'zod';
import { ApiError, send, type ApiConfig } from '../api';

const HTTP_CONFLICT = 409;

/** Answer of POST /v1/threads/:id:compact (202): the agent is null for a room with no agent named. */
export const CompactAccepted = z.object({
  threadId: z.string().min(1),
  agentId: z.string().min(1).nullable(),
});
/** Inferred type of {@link CompactAccepted}. */
export type CompactAccepted = z.infer<typeof CompactAccepted>;

/** PATCH /v1/threads/:id answered 409 `version_conflict`; `state` is the current state. */
export class ThreadStateConflictError extends Error {
  readonly state: ThreadState;

  constructor(state: ThreadState) {
    super('thread state version conflict');
    this.name = 'ThreadStateConflictError';
    this.state = state;
  }
}

const StaleThreadState = z.object({ code: z.literal('version_conflict'), state: ThreadState });

/** The thread state calls: state, patch, fork, compact and context usage of one thread. */
export interface ThreadsApi {
  /** The thread's stored state; version 0 when it has none yet. */
  getThreadState(threadId: string): Promise<ThreadState>;
  /**
   * Saves the title, archive flag and/or goal and returns the new state. Rejects with a ZodError,
   * without calling the API, when the patch breaks the contract, and with a
   * {@link ThreadStateConflictError} on 409 `version_conflict`. Other refusals are ApiErrors; a
   * 409 `thread_archived` has reason `thread_archived`.
   */
  patchThread(threadId: string, patch: PatchThread): Promise<ThreadState>;
  /** Forks the 1:1 thread at a message (201 `{threadId}`); rejects with an ApiError on 404. */
  forkThread(threadId: string, input: ForkThread): Promise<ForkThreadResponse>;
  /**
   * Asks the agent to summarise older turns (202). `agentId` names a room member; omit it for a
   * 1:1 thread. Rejects with an ApiError on 404.
   */
  compactThread(threadId: string, agentId?: string): Promise<CompactAccepted>;
  /** The context window use at the thread's newest model call. */
  getThreadContext(threadId: string): Promise<ThreadContextUsage>;
}

/** Maps a 409 `version_conflict` (it carries the current state) to a ThreadStateConflictError. */
function asStateConflict(err: unknown): unknown {
  if (!(err instanceof ApiError) || err.status !== HTTP_CONFLICT) return err;
  const stale = StaleThreadState.safeParse(err.body);
  return stale.success ? new ThreadStateConflictError(stale.data.state) : err;
}

function threadUrl(config: ApiConfig, threadId: string, suffix = ''): string {
  return `${config.apiUrl}/v1/threads/${encodeURIComponent(threadId)}${suffix}`;
}

/** PATCHes the thread; a 409 `version_conflict` becomes a ThreadStateConflictError. */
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

/**
 * Creates the thread state client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the thread state client.
 */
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
  };
}
