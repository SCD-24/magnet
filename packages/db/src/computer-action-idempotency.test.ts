import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

const FILE = '0048_computer_action_idempotency.sql';

describe(`${FILE} (static)`, () => {
  const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');

  it('supersedes decisions, replaces the one-allow index and adds result columns', () => {
    expect(sql).toContain('superseded_at timestamptz');
    expect(sql).toContain('policy_decision_one_live_allow_per_request');
    expect(sql).toContain("WHERE outcome = 'allow' AND superseded_at IS NULL");
    expect(sql).toContain('DROP INDEX IF EXISTS policy.policy_decision_one_allow_per_request');
    expect(sql).toContain('(task_id, request_id)');
    expect(sql).toContain('result_summary text');
    expect(sql).not.toMatch(/PASSWORD|LOGIN/i);
  });
});
