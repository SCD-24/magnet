import type { Client } from '@connectrpc/connect';
import type { UserSecrets } from '@magnet/guard-proto';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { resyncTick } from './secrets-resync.js';

const USER = '01M9T8F6VQRS9QV8A7296MMQB8';

describe('resyncTick shutdown bound', () => {
  it('stops processing remaining queued hosts as soon as shouldStop returns true', async () => {
    const query = vi.fn().mockImplementation((sql: string) => {
      if (sql.includes('user_secret_resync_pending')) {
        return Promise.resolve({
          rows: [
            { user_id: USER, host: 'a.example.com' },
            { user_id: USER, host: 'b.example.com' },
          ],
        });
      }
      return Promise.resolve({ rows: [] });
    });
    const client = { query, release: vi.fn() };
    const connect = vi.fn().mockResolvedValue(client);
    const pool = { connect } as unknown as pg.Pool;
    const grpc = { putHostRoutes: vi.fn() } as unknown as Client<typeof UserSecrets>;
    const logger = { info: vi.fn(), warn: vi.fn() } as unknown as Logger;

    const written = await resyncTick(pool, grpc, logger, 50, () => true);

    expect(written).toBe(0);
    // Only the initial queuedHosts() read connects; no per-host transactions run.
    expect(connect).toHaveBeenCalledTimes(1);
    expect(grpc.putHostRoutes).not.toHaveBeenCalled();
  });
});
