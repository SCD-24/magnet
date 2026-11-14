import { withUserContext } from '@magnet/db';
import { KEEP_AWAKE_CHECK_DUE_EVENT, WAKE_FIRED_EVENT } from '@magnet/runtime-contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
/** A type outside the runtime_subscriber_read allow-list. */
const UNLISTED_TYPE = 'task.completed';

describe.skipIf(!DATABASE_URL)('runtime_subscriber_read against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const listedId = ulid();
  const wakeFiredId = ulid();
  const unlistedId = ulid();

  const insert = (id: string, type: string): Promise<unknown> =>
    withUserContext(admin, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, $2, '{}', now(), $3, 'computer-runtime', 'system')`,
        [id, type, userId],
      ),
    );

  /** Ids of the test events runtime_service sees with no tenant context (the cross-tenant path). */
  const visibleIds = async (): Promise<string[]> => {
    const r = await runtime.query<{ id: string }>(
      'SELECT id FROM event_log.event WHERE id = ANY($1::text[])',
      [[listedId, wakeFiredId, unlistedId]],
    );
    return r.rows.map((row) => row.id).sort();
  };

  beforeAll(async () => {
    await insert(listedId, KEEP_AWAKE_CHECK_DUE_EVENT);
    await insert(wakeFiredId, WAKE_FIRED_EVENT);
    await insert(unlistedId, UNLISTED_TYPE);
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  it('reads computer.keep_awake_check_due and computer.wake_fired across tenants and no type outside the list', async () => {
    expect(await visibleIds()).toEqual([listedId, wakeFiredId].sort());
  });
});
