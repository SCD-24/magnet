import type pg from 'pg';
import { sendAlive } from './stream-alive.js';
import type { AliveNotice } from './stream-alive.js';
import { fetchWaitingTasks } from './sub-agents.js';
import type { WaitingTask } from './sub-agents.js';

/** Most (user, task) lookups an {@link AliveRelay} remembers; the oldest is forgotten first. */
export const ALIVE_RELAY_CACHE_MAX = 2000;

/** What an {@link AliveRelay} needs to look up the tasks waiting on a sub-agent. */
export interface AliveRelayDeps {
  pool: pg.Pool;
  logger: { warn(fields: object, message: string): void };
}

/**
 * Forwards a task's alive notice to its user's sockets, and repeats it for the tasks waiting on
 * that task when it is a sub-agent's or a delegate_task child's: a parent waiting on it runs no
 * step and would show as stalled in the chat while the child is still working. The frame repeated
 * for a sub-agent's waiting task is marked `subAgents`, so the chat also learns that it has
 * sub-agents to list; a delegation ancestor gets a plain frame, as it has none, plus the child's live
 * `status` so its chat shows the child's retry or slow-provider wait. A task pings
 * every few seconds, so the lookup is remembered per user and task (the link never changes); the
 * key includes the user so one tenant's answer is never served to another.
 */
export class AliveRelay<S> {
  private readonly known = new Map<string, readonly WaitingTask[]>();

  constructor(private readonly send: (ws: S, frame: unknown) => unknown) {}

  /**
   * Send the alive frame of the notice's task, then one per task waiting on it. Never rejects: a
   * failed lookup is logged and only the task's own frame is sent.
   * @param deps - pool and logger.
   * @param notice - the parsed task_alive notice.
   * @param sockets - the user's sockets, or undefined when the user has none.
   */
  async forward(
    deps: AliveRelayDeps,
    notice: AliveNotice,
    sockets: Iterable<S> | undefined,
  ): Promise<void> {
    if (sockets === undefined) return;
    sendAlive(sockets, notice.taskId, this.send, false, notice.queued === true, notice.status);
    for (const waiting of await this.waitingOn(deps, notice)) {
      const isSubAgent = waiting.kind === 'sub_agent';
      const status = isSubAgent ? undefined : notice.status;
      sendAlive(sockets, waiting.taskId, this.send, isSubAgent, false, status);
    }
  }

  private async waitingOn(
    deps: AliveRelayDeps,
    notice: AliveNotice,
  ): Promise<readonly WaitingTask[]> {
    const key = `${notice.userId}:${notice.taskId}`;
    const hit = this.known.get(key);
    if (hit !== undefined) return hit;
    try {
      const found = await fetchWaitingTasks(deps.pool, notice.userId, notice.taskId);
      this.remember(key, found);
      return found;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      deps.logger.warn({ event: 'stream.alive_waiting_failed', err: msg }, 'lookup failed');
      return [];
    }
  }

  private remember(key: string, waiting: readonly WaitingTask[]): void {
    const oldest = this.known.size >= ALIVE_RELAY_CACHE_MAX ? this.known.keys().next() : undefined;
    if (oldest !== undefined && oldest.done !== true) this.known.delete(oldest.value);
    this.known.set(key, waiting);
  }
}
