import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

describe('0025_agent_message_text_read (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0025_agent_message_text_read.sql'), 'utf8');

  it('grants only SELECT (text) on runtime.agent_message to platform_api_reader', () => {
    const statements = sql.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('--'));
    expect(statements).toEqual([
      'GRANT SELECT (text) ON runtime.agent_message TO platform_api_reader;',
    ]);
  });
});
