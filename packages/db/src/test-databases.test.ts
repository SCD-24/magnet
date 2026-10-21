import { describe, expect, it } from 'vitest';
import { dropRunDatabases, prepareTestDatabases, testDbName } from './test-databases.js';

const IDENTIFIER_LIMIT = 63;

describe('testDbName', () => {
  it('joins base and slug', () => {
    expect(testDbName('magnet', 'db')).toBe('magnet_test_db');
  });

  it('sanitizes the slug to [a-z0-9_]', () => {
    expect(testDbName('magnet', '@Magnet/Db-1')).toBe('magnet_test__magnet_db_1');
  });

  it('includes a sanitized runId', () => {
    expect(testDbName('magnet', 'db', 'Ab-1')).toBe('magnet_test_ab_1_db');
    expect(testDbName('magnet', 'template', 'r1')).toBe('magnet_test_r1_template');
  });

  it('caps the name at the identifier limit', () => {
    expect(testDbName('magnet', 'x'.repeat(100))).toHaveLength(IDENTIFIER_LIMIT);
  });
});

describe('prepareTestDatabases name checks', () => {
  it('refuses slugs that collide after sanitizing, before connecting', async () => {
    await expect(
      prepareTestDatabases('postgres://u@127.0.0.1:1/magnet', ['a-b', 'a_b']),
    ).rejects.toThrow('collision');
  });

  it('refuses a slug that names the template', async () => {
    await expect(
      prepareTestDatabases('postgres://u@127.0.0.1:1/magnet', ['template']),
    ).rejects.toThrow('collision');
  });
});

describe('dropRunDatabases prefix check', () => {
  it('refuses a run prefix the identifier limit would truncate, before connecting', async () => {
    await expect(
      dropRunDatabases(`postgres://u@127.0.0.1:1/${'b'.repeat(IDENTIFIER_LIMIT)}`, 'r1'),
    ).rejects.toThrow('identifier limit');
  });
});
