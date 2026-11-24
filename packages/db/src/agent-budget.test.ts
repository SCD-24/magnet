import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

describe('0045_agent_budgets (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0045_agent_budgets.sql'), 'utf8');

  it('forces row level security, creates a NOLOGIN role and is re-runnable', () => {
    expect(sql).toContain('ALTER TABLE runtime.agent_budget ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE runtime.agent_budget FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS runtime.agent_budget');
    expect(sql).toContain('CREATE ROLE platform_api_budgets NOLOGIN;');
    expect(sql).not.toMatch(/\bLOGIN PASSWORD\b/);
    expect(sql).toContain('DROP POLICY IF EXISTS agent_worker_select_types ON event_log.event;');
  });
});

describe('0049_agent_period_spend (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0049_agent_period_spend.sql'), 'utf8');

  it('is an invoker-rights, idempotent function that only the two callers may run', () => {
    expect(sql).toContain('CREATE SCHEMA IF NOT EXISTS usage;');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION usage.agent_period_spend(');
    expect(sql).toContain('SECURITY INVOKER');
    expect(sql).not.toMatch(/SECURITY\s+DEFINER/);
    expect(sql).toContain('FROM PUBLIC;');
    expect(sql).toContain('TO agent_worker_writer, platform_api_budgets;');
    expect(sql).not.toMatch(/\bLOGIN PASSWORD\b/);
  });
});

describe('0225_agent_budget_default (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0225_agent_budget_default.sql'), 'utf8');

  it('forces row level security, is re-runnable and grants DELETE only to platform_api_budgets', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS runtime.agent_budget_default');
    expect(sql).toContain('ALTER TABLE runtime.agent_budget_default OWNER TO runtime_owner;');
    expect(sql).toContain('ALTER TABLE runtime.agent_budget_default ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE runtime.agent_budget_default FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain(
      'DROP POLICY IF EXISTS tenant_isolation ON runtime.agent_budget_default;',
    );
    expect(sql).toContain(
      'GRANT INSERT, UPDATE, DELETE ON runtime.agent_budget_default TO platform_api_budgets;',
    );
    expect(sql).toContain('GRANT DELETE ON runtime.agent_budget TO platform_api_budgets;');
    expect(sql).not.toMatch(/\bLOGIN PASSWORD\b/);
  });
});
