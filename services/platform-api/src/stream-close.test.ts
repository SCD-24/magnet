import { EventEmitter } from 'node:events';
import { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createStream } from './stream.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

describe('stream close during connect', () => {
  it('ends a late-connecting listener without LISTENing', async () => {
    let finish: () => void = () => undefined;
    const query = vi.fn();
    const end = vi.fn(() => Promise.resolve());
    const fake = Object.assign(new EventEmitter(), {
      connect: () => new Promise<void>((resolve) => (finish = resolve)),
      query,
      end,
    });
    const stream = createStream({
      verifier: stubVerifier,
      userDirectory: stubDirectory({}),
      pool: {} as pg.Pool,
      logger: createLogger('test', 'silent'),
      listenClientFactory: () => fake as unknown as pg.Client,
    });
    await stream.close();
    finish();
    await vi.waitFor(() => expect(end).toHaveBeenCalled());
    expect(query).not.toHaveBeenCalled();
  });
});
