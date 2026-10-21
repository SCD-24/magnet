import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sql } from './memory-admin.fixtures.js';
import { migrationsDir } from './migrate.js';

describe('0047_memory_admin (static)', () => {
  it('adds created_at and version idempotently, plus the listing index', () => {
    expect(sql()).toContain(
      'ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()',
    );
    expect(sql()).toContain('ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 1');
    expect(sql()).toContain('ON memory.memory_item (user_id, agent_id, updated_at DESC)');
  });

  it('creates the writer role NOLOGIN, only when missing, and never a password', () => {
    expect(sql()).toContain('CREATE ROLE memory_engine_writer NOLOGIN');
    expect(sql()).toContain(
      "IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memory_engine_writer')",
    );
    expect(sql()).toContain(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON memory.memory_item TO memory_engine_writer',
    );
  });

  it('restates tenant_isolation with an explicit WITH CHECK and keeps FORCE RLS in 0009', () => {
    const policy = /CREATE POLICY tenant_isolation ON memory\.memory_item\s+USING[\s\S]*?;/.exec(
      sql(),
    );
    expect(policy?.[0]).toContain("WITH CHECK (user_id = current_setting('app.user_id', true))");
    expect(readFileSync(resolve(migrationsDir, '0009_memory.sql'), 'utf8')).toContain(
      'ALTER TABLE memory.memory_item FORCE ROW LEVEL SECURITY;',
    );
  });
});
