import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

const sql = readFileSync(resolve(migrationsDir, '0340_restore_fell_back_event.sql'), 'utf8');
const policyTypes = (file: string): string[] => {
  const text = readFileSync(resolve(migrationsDir, file), 'utf8');
  const list = /CREATE POLICY computer_service_insert_types[\s\S]*?type IN \(([\s\S]*?)\)/.exec(
    text,
  );
  return [...(list?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1] ?? '');
};

describe('0340_restore_fell_back_event (static)', () => {
  it('re-creates the computer_service insert policy and is re-runnable', () => {
    expect(sql).toContain(
      'DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;',
    );
    expect(sql).toContain('AS RESTRICTIVE FOR INSERT TO computer_service');
  });

  it('keeps every type of 0316 and adds computer.restore_fell_back as a system event', () => {
    const before = policyTypes('0316_agent_folder_release.sql');
    const after = policyTypes('0340_restore_fell_back_event.sql');
    expect(after).toEqual([...before, 'computer.restore_fell_back']);
    expect(sql).toMatch(/AND trust = 'system' AND source = 'computer-runtime'/);
  });

  it('leaves runtime_subscriber_read alone: no service reads the event yet', () => {
    expect(sql).not.toMatch(/CREATE POLICY runtime_subscriber_read/);
  });
});
