import { createLogger } from '@magnet/service-kit';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { syncTriggers } from './sync.js';
import type { TriggerSourceLike } from './sync.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const HOUR_MS = 3_600_000;

interface StoredTrigger {
  id: string;
  kind: string;
  definition_version: number;
  goal: string | null;
  next_fire_at: Date | null;
}

function source(
  agentId: string,
  userId: string,
  definitionVersion: number,
  triggers: unknown,
): TriggerSourceLike {
  return {
    agentId,
    userId,
    definitionVersion,
    triggersJson: Buffer.from(JSON.stringify(triggers)),
  };
}

function registryOf(sources: TriggerSourceLike[]) {
  return { listTriggerSources: () => Promise.resolve({ sources, nextPageToken: '' }) };
}

describe.skipIf(!DATABASE_URL)('syncTriggers against postgres', () => {
  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  pool.on('connect', (c) => void c.query('SET ROLE scheduler_service'));
  const logger = createLogger('test', 'silent');

  afterAll(async () => {
    await pool.end();
  });

  const stored = async (agentId: string): Promise<StoredTrigger[]> => {
    const res = await pool.query<StoredTrigger>(
      'SELECT id, kind, definition_version, goal, next_fire_at FROM scheduling."trigger" WHERE agent_id = $1 ORDER BY kind, id',
      [agentId],
    );
    return res.rows;
  };

  const triggers = {
    crons: [{ schedule: '0 * * * *', goal: 'hourly' }],
    event_filters: [{ type: 'email.received', match: { folder: 'inbox' } }],
  };

  it(
    'inserts rows for a new agent',
    async () => {
      const agentId = ulid();
      const now = new Date('2025-06-01T10:30:00Z');
      await syncTriggers({
        pool,
        logger,
        now: () => now,
        registry: registryOf([source(agentId, ulid(), 1, triggers)]),
      });
      const rows = await stored(agentId);
      expect(rows.map((r) => r.kind)).toEqual(['event', 'schedule']);
      expect(rows[0]?.next_fire_at).toBeNull();
      expect(rows[1]?.next_fire_at?.toISOString()).toBe('2025-06-01T11:00:00.000Z');
      expect(rows[1]?.goal).toBe('hourly');
    },
    TIMEOUT_MS,
  );

  it(
    'is a no-op for the same version and preserves next_fire_at',
    async () => {
      const agentId = ulid();
      const src = source(agentId, ulid(), 1, triggers);
      const first = new Date('2025-06-01T10:30:00Z');
      await syncTriggers({ pool, logger, now: () => first, registry: registryOf([src]) });
      const before = await stored(agentId);
      const later = new Date(first.getTime() + 5 * HOUR_MS);
      const reordered = source(agentId, src.userId, 1, {
        event_filters: [{ match: { folder: 'inbox' }, type: 'email.received' }],
        crons: [{ goal: 'hourly', schedule: '0 * * * *' }],
      });
      const result = await syncTriggers({
        pool,
        logger,
        now: () => later,
        registry: registryOf([reordered]),
      });
      expect(result.unchanged).toBe(1);
      expect(await stored(agentId)).toEqual(before);
    },
    TIMEOUT_MS,
  );

  it(
    'replaces rows when the definition version changes',
    async () => {
      const agentId = ulid();
      const userId = ulid();
      await syncTriggers({
        pool,
        logger,
        registry: registryOf([source(agentId, userId, 1, triggers)]),
      });
      const before = await stored(agentId);
      await syncTriggers({
        pool,
        logger,
        registry: registryOf([source(agentId, userId, 2, { crons: ['*/5 * * * *'] })]),
      });
      const after = await stored(agentId);
      expect(after).toHaveLength(1);
      expect(after[0]?.definition_version).toBe(2);
      expect(before.map((r) => r.id)).not.toContain(after[0]?.id);
    },
    TIMEOUT_MS,
  );

  it(
    'deletes rows of agents the registry no longer returns',
    async () => {
      const agentId = ulid();
      await syncTriggers({
        pool,
        logger,
        registry: registryOf([source(agentId, ulid(), 1, triggers)]),
      });
      expect(await stored(agentId)).toHaveLength(2);
      const result = await syncTriggers({ pool, logger, registry: registryOf([]) });
      expect(result.deleted).toBeGreaterThanOrEqual(2);
      expect(await stored(agentId)).toHaveLength(0);
    },
    TIMEOUT_MS,
  );

  it(
    'concurrent replicas syncing one agent produce a single set of rows',
    async () => {
      const src = source(ulid(), ulid(), 1, triggers);
      const deps = { pool, logger, registry: registryOf([src]) };
      await Promise.all([syncTriggers(deps), syncTriggers(deps), syncTriggers(deps)]);
      expect(await stored(src.agentId)).toHaveLength(2);
    },
    TIMEOUT_MS,
  );

  it(
    'does not prune rows of an unseen agent minted after the pass began',
    async () => {
      const agentId = ulid();
      const userId = ulid();
      const newer = ulid(Date.now() + HOUR_MS);
      await withUserContext(pool, userId, (c) =>
        c.query(
          `INSERT INTO scheduling."trigger" (id, user_id, agent_id, definition_version, kind, spec, goal, next_fire_at)
           VALUES ($1, $2, $3, 1, 'event', '{"type":"x"}', 'g', NULL)`,
          [newer, userId, agentId],
        ),
      );
      await syncTriggers({ pool, logger, registry: registryOf([]) });
      expect(await stored(agentId)).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    'deletes nothing when the registry fails mid-pass',
    async () => {
      const agentId = ulid();
      await syncTriggers({
        pool,
        logger,
        registry: registryOf([source(agentId, ulid(), 1, triggers)]),
      });
      let calls = 0;
      const failing = {
        listTriggerSources: () => {
          calls += 1;
          if (calls === 1) return Promise.resolve({ sources: [], nextPageToken: 'more' });
          return Promise.reject(new Error('registry down'));
        },
      };
      await expect(syncTriggers({ pool, logger, registry: failing })).rejects.toThrow(
        'registry down',
      );
      expect(await stored(agentId)).toHaveLength(2);
    },
    TIMEOUT_MS,
  );
});
