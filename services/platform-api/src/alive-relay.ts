import type pg from 'pg';
import { sendAlive } from './stream-alive.js';
import type { AliveNotice } from './stream-alive.js';
import { fetchWaitingTasks } from './sub-agents.js';
import type { WaitingTask } from './sub-agents.js';

export const ALIVE_RELAY_CACHE_MAX = 2000;

export interface AliveRelayDeps {
  pool: pg.Pool;
  logger: { warn(fields: object, message: string): void };
}

export class AliveRelay<S> {
  private readonly known = new Map<string, readonly WaitingTask[]>();

  constructor(private readonly send: (ws: S, frame: unknown) => unknown) {}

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
