import type pg from 'pg';
import type { E2EUser } from '../platform-api/model-e2e-harness.js';

const HTTP_CREATED = 201;

export interface TaskRow {
  id: string;
  owner_agent_id: string;
  hop: number;
  status: string;
  requested_by: string | null;
}

export interface DroppedRow {
  reason: string;
  hop: number;
  limit: number;
  threadId: string;
}

export interface RoomHarnessDeps {
  baseUrl: string;
  asRole<T>(role: string, userId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
}

export interface RoomHarness {
  createRoom(
    user: E2EUser,
    agentIds: string[],
    title?: string,
    options?: { legacy?: boolean },
  ): Promise<string>;
  tasksOf(user: E2EUser, correlationId: string): Promise<TaskRow[]>;
  droppedOf(user: E2EUser, roomId: string): Promise<DroppedRow[]>;
}

export function roomHarness(deps: RoomHarnessDeps): RoomHarness {
  return {
    async createRoom(user, agentIds, title = 'core flow', options = {}) {
      const res = await fetch(`${deps.baseUrl}/v1/rooms`, {
        method: 'POST',
        headers: { authorization: user.authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ title, agent_ids: agentIds }),
      });
      if (res.status !== HTTP_CREATED) {
        throw new Error(`create room failed: ${String(res.status)} ${await res.text()}`);
      }
      const roomId = ((await res.json()) as { id: string }).id;
      if (options.legacy === true) {
        await deps.asRole('platform_api_rooms', user.userId, (c) =>
          c.query('UPDATE runtime.room SET lead_agent_id = NULL WHERE id = $1', [roomId]),
        );
      }
      return roomId;
    },
    tasksOf: (user, correlationId) =>
      deps.asRole('platform_api_reader', user.userId, async (c) => {
        const res = await c.query<TaskRow>(
          `SELECT id, owner_agent_id, hop, status, requested_by FROM runtime.task
           WHERE correlation_id = $1 ORDER BY id`,
          [correlationId],
        );
        return res.rows;
      }),
    droppedOf: (user, roomId) =>
      deps.asRole('platform_api_reader', user.userId, async (c) => {
        const res = await c.query<{ payload: DroppedRow }>(
          `SELECT payload FROM event_log.event
           WHERE type = 'agent.message.dropped' AND payload ->> 'threadId' = $1 ORDER BY id`,
          [roomId],
        );
        return res.rows.map((r) => r.payload);
      }),
  };
}
