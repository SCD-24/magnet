import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const PASSWORD = 's3cretpw';
/** Port 1 so nothing can accept a connection even if the guard were bypassed. */
const LIVE_URL = `postgres://u:${PASSWORD}@127.0.0.1:1/magnet`;
const TEST_URL = `postgres://u:${PASSWORD}@127.0.0.1:1/magnet_test`;
const NO_DB_URL = `postgres://u:${PASSWORD}@127.0.0.1:1`;
const UNPARSEABLE_URL = `postgres://u:${PASSWORD}@127.0.0.1:1/magnet#`.replace('u:', 'u#:');
const URL_FRAGMENTS = [PASSWORD, '127.0.0.1', 'postgres://', 'u:'];
const SPAWN_TIMEOUT_MS = 120_000;
const E2E_TEST_TIMEOUT_MS = SPAWN_TIMEOUT_MS + 10_000;
const here = dirname(fileURLToPath(import.meta.url));
const DB_PACKAGE = resolve(here, '../packages/db');

let assertTestDatabaseUrl: (url: string | undefined) => void;

// The guard module checks process.env.DATABASE_URL when imported, so import it with that unset.
beforeAll(async () => {
  vi.stubEnv('DATABASE_URL', '');
  ({ assertTestDatabaseUrl } = await import('../scripts/test-db-guard.mjs'));
  vi.unstubAllEnvs();
});

/**
 * Run `assertTestDatabaseUrl` and return the thrown message.
 * @param url - connection URL.
 * @returns the error message.
 */
function messageFor(url: string): string {
  try {
    assertTestDatabaseUrl(url);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected assertTestDatabaseUrl to throw');
}

/**
 * Assert the message names the rule and the fix and carries no part of the URL.
 * @param message - thrown message.
 */
function expectSafeMessage(message: string): void {
  expect(message).toContain('_test');
  expect(message).toContain('pnpm test:integration');
  for (const fragment of URL_FRAGMENTS) expect(message).not.toContain(fragment);
}

describe('assertTestDatabaseUrl', () => {
  it('throws for a non-_test database without echoing the URL', () => {
    expectSafeMessage(messageFor(LIVE_URL));
  });

  it('accepts a _test database and is a no-op when unset or empty', () => {
    expect(() => assertTestDatabaseUrl(TEST_URL)).not.toThrow();
    expect(() => assertTestDatabaseUrl(undefined)).not.toThrow();
    expect(() => assertTestDatabaseUrl('')).not.toThrow();
  });

  it('fails closed on a URL it cannot parse or one with no database name', () => {
    expectSafeMessage(messageFor(UNPARSEABLE_URL));
    expectSafeMessage(messageFor(NO_DB_URL));
  });
});

describe('integration vitest suite', () => {
  it(
    'refuses to run a db test against a non-_test DATABASE_URL',
    () => {
      const result = spawnSync('pnpm', ['exec', 'vitest', 'run', 'src/agent-budget.db.test.ts'], {
        cwd: DB_PACKAGE,
        encoding: 'utf8',
        timeout: SPAWN_TIMEOUT_MS,
        env: { ...process.env, VITEST_SUITE: 'integration', DATABASE_URL: LIVE_URL },
      });
      const output = `${result.stdout}${result.stderr}`;
      expect(result.status).not.toBe(0);
      expect(output).toContain('refusing to run tests');
      expect(output).toContain('pnpm test:integration');
      expect(output).not.toContain(PASSWORD);
    },
    E2E_TEST_TIMEOUT_MS,
  );
});
