import nodeConsole from 'node:console';
import { URL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDatabaseSql,
  createDbHint,
  maskSecrets,
  prepareTestEnv,
  resolveMaintenanceUrl,
  resolveTestDatabaseUrl,
  testDatabaseName,
} from '../scripts/test-db.mjs';

const SECRET = 'p@ss/w:rd';
const ENCODED_SECRET = encodeURIComponent(SECRET);
/** Fake password whose `#` makes `new URL` throw, and whose bare `%` is not decodable. */
const BAD_HASH_PASSWORD = 'pa#ss';
const BAD_HASH_URL = `postgres://magnet:${BAD_HASH_PASSWORD}@localhost:5432/magnet`;
const BAD_PERCENT_PASSWORD = 'p%ZZ';
const BAD_PERCENT_URL = `postgres://magnet:${BAD_PERCENT_PASSWORD}@localhost:5432/magnet`;
const DEV_URL = `postgres://magnet:${ENCODED_SECRET}@localhost:5432/magnet?sslmode=disable`;

describe('resolveTestDatabaseUrl', () => {
  it('derives <name>_test from the database name and keeps credentials and query', () => {
    const url = new URL(resolveTestDatabaseUrl(DEV_URL));
    expect(url.pathname).toBe('/magnet_test');
    expect(url.username).toBe('magnet');
    expect(url.password).toBe(ENCODED_SECRET);
    expect(url.host).toBe('localhost:5432');
    expect(url.search).toBe('?sslmode=disable');
  });

  it('leaves a name that already ends with _test unchanged', () => {
    const url = 'postgres://magnet:pw@localhost:5432/magnet_test';
    expect(resolveTestDatabaseUrl(url)).toBe(url);
    expect(testDatabaseName('magnet_test')).toBe('magnet_test');
  });

  it('rejects a URL without a database name', () => {
    expect(() => resolveTestDatabaseUrl('postgres://magnet:pw@localhost:5432')).toThrow(
      /database name/,
    );
  });
});

describe('resolveMaintenanceUrl', () => {
  it('points at the postgres database and keeps credentials and query', () => {
    const url = new URL(resolveMaintenanceUrl(DEV_URL));
    expect(url.pathname).toBe('/postgres');
    expect(url.password).toBe(ENCODED_SECRET);
    expect(url.search).toBe('?sslmode=disable');
  });
});

describe('createDatabaseSql', () => {
  it('quotes the identifier and clones template1', () => {
    expect(createDatabaseSql('magnet_test')).toBe(
      'CREATE DATABASE "magnet_test" TEMPLATE template1',
    );
    expect(createDatabaseSql('a"b; DROP DATABASE x')).toBe(
      'CREATE DATABASE "a""b; DROP DATABASE x" TEMPLATE template1',
    );
  });
});

describe('maskSecrets', () => {
  it('masks the encoded and decoded password and drops no other text', () => {
    const text = `connect ${DEV_URL} failed for ${SECRET}`;
    const masked = maskSecrets(text, DEV_URL);
    expect(masked).not.toContain(SECRET);
    expect(masked).not.toContain(ENCODED_SECRET);
    expect(masked).toContain('failed for');
  });

  it('returns the text unchanged when the URL has no password', () => {
    expect(maskSecrets('nothing here', 'postgres://magnet@localhost/magnet')).toBe('nothing here');
  });
});

describe('malformed DATABASE_URL', () => {
  afterEach(() => vi.restoreAllMocks());

  it('resolveTestDatabaseUrl fails with a message that leaks no userinfo', () => {
    let message = '';
    try {
      resolveTestDatabaseUrl(BAD_HASH_URL);
    } catch (error) {
      message = String((error as Error).message);
    }
    expect(message).toMatch(/not a valid URL/);
    expect(message).not.toContain('pa');
    expect(message).not.toContain('magnet');
  });

  it('maskSecrets never throws and masks the password of an unparseable URL', () => {
    const text = `failed: ${BAD_HASH_URL} / ${BAD_HASH_PASSWORD}`;
    const masked = maskSecrets(text, BAD_HASH_URL);
    expect(masked).not.toContain(BAD_HASH_PASSWORD);
    expect(masked).toContain('failed:');
  });

  it('maskSecrets masks a password with a bare % without throwing', () => {
    const masked = maskSecrets(`bad ${BAD_PERCENT_PASSWORD}`, BAD_PERCENT_URL);
    expect(masked).not.toContain(BAD_PERCENT_PASSWORD);
  });

  it('prepareTestEnv returns ok:false and prints no password', () => {
    const spy = vi.spyOn(nodeConsole, 'error').mockImplementation(() => undefined);
    const result = prepareTestEnv({ DATABASE_URL: BAD_HASH_URL }, '/nonexistent');
    expect(result.ok).toBe(false);
    const printed = spy.mock.calls.flat().join('\n');
    expect(printed).toMatch(/not a valid URL/);
    expect(printed).not.toContain('pa');
  });
});

describe('createDbHint', () => {
  it('names the one command with the derived database and role, without the password', () => {
    const hint = createDbHint(DEV_URL);
    expect(hint).toContain(
      "docker compose exec postgres psql -U postgres -c 'CREATE DATABASE magnet_test OWNER magnet'",
    );
    expect(hint).not.toContain(SECRET);
    expect(hint).not.toContain(ENCODED_SECRET);
  });
});
