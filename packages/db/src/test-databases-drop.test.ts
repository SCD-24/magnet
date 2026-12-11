import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dropRunDatabases } from './test-databases.js';

const BASE = 'postgres://u@127.0.0.1:1/magnet';
const DROP_RETRY_MS = 500;
const DROP_ATTEMPTS = 5;

/** The error Postgres gives a non-superuser whose DROP ... WITH (FORCE) meets a superuser's backend. */
const denied = (): Error =>
  Object.assign(new Error('permission denied to terminate process'), { code: '42501' });

/** Fake admin connection: the run owns two databases; `dropOutcome` decides each DROP. */
function fakeAdmin(dropOutcome: (sql: string, call: number) => void) {
  const drops: string[] = [];
  vi.spyOn(pg.Client.prototype, 'connect').mockResolvedValue(undefined as never);
  vi.spyOn(pg.Client.prototype, 'end').mockResolvedValue(undefined as never);
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation((async (sql: string) => {
    if (sql.startsWith('SELECT')) {
      return { rows: [{ datname: 'magnet_test_r1_template' }, { datname: 'magnet_test_r1_x' }] };
    }
    drops.push(sql);
    dropOutcome(sql, drops.length);
    return { rows: [] };
  }) as never);
  return drops;
}

describe('dropRunDatabases when Postgres refuses to terminate a backend', () => {
  let stderr: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries the drop and succeeds once the backend is gone', async () => {
    const drops = fakeAdmin((_sql, call) => {
      if (call === 1) throw denied();
    });
    const done = dropRunDatabases(BASE, 'r1');
    await vi.advanceTimersByTimeAsync(DROP_RETRY_MS);
    await done;
    expect(drops).toHaveLength(3); // template twice, the copy once
    expect(stderr).not.toHaveBeenCalled();
  });

  it('leaves a database that stays undroppable, warns, and still drops the others', async () => {
    const drops = fakeAdmin((sql) => {
      if (sql.includes('magnet_test_r1_template')) throw denied();
    });
    const done = dropRunDatabases(BASE, 'r1');
    await vi.advanceTimersByTimeAsync(DROP_RETRY_MS * DROP_ATTEMPTS);
    await expect(done).resolves.toBeUndefined();
    expect(drops.filter((s) => s.includes('_template'))).toHaveLength(DROP_ATTEMPTS);
    expect(drops.at(-1)).toContain('magnet_test_r1_x');
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('left magnet_test_r1_template'));
  });

  it('still throws any other drop error', async () => {
    fakeAdmin(() => {
      throw Object.assign(new Error('permission denied to drop database'), { code: '42501' });
    });
    await expect(dropRunDatabases(BASE, 'r1')).rejects.toThrow('permission denied to drop');
  });
});
