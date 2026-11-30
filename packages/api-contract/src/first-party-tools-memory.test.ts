import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_AGENT_TOOLS,
  FIRST_PARTY_TOOL_IDS,
  FIRST_PARTY_TOOL_SEEDS,
} from './first-party-tools.js';
import {
  MEMORY_DESCRIPTION,
  MEMORY_RISK_CLASSES,
  MEMORY_SCHEMA,
} from './first-party-tools-memory.js';
import { MEMORY_DESTINATION, MEMORY_TOOL_ID, SEARCH_QUERY_MAX, SearchInput } from './retrieval.js';
import { SETUP_ONLY_TOOL_IDS } from './setups.js';
import { TOOL_RISKS } from './tool-catalog.js';

// The memory@1 seed that migration 0188 writes into tools.tool and tools.tool_version. The seed
// here must stay equal to it, so the test reads the literals out of the committed migration.
const MIGRATION = new URL('../../../db/migrations/0188_memory_tool.sql', import.meta.url);
const SQL = readFileSync(MIGRATION, 'utf8');

/** The seed row of the migration: id, name, description, schema and risk classes. */
const SEED_ROW =
  /\(\s*'([^']*)',\s*'([^']*)',\s*'([^']*)',\s*\$json\$([\s\S]*?)\$json\$::jsonb,\s*'([^']*)'::jsonb\s*\)/;

const migrationSeed = (): Record<string, unknown> => {
  const match = SEED_ROW.exec(SQL);
  if (!match) throw new Error('no seed row in migration 0188');
  const [, id, name, description, schema, risk] = match;
  return {
    id,
    name,
    kind: 'builtin',
    description,
    schema: JSON.parse(schema ?? '') as unknown,
    riskClasses: JSON.parse(risk ?? '') as unknown,
  };
};

type Action = { description: string; destination: string; input_schema: Record<string, unknown> };
const actions = MEMORY_SCHEMA.actions as Record<string, Action>;
const input = z.fromJSONSchema(actions.search?.input_schema ?? {});
const ok = { query: 'trip notes', sources: ['memory'] };

describe('memory tool seed', () => {
  const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === MEMORY_TOOL_ID);

  it('is a valid seed with one read action to the memory destination', () => {
    expect(seed).toEqual({
      id: 'memory',
      name: 'memory',
      kind: 'builtin',
      description: MEMORY_DESCRIPTION,
      schema: MEMORY_SCHEMA,
      riskClasses: MEMORY_RISK_CLASSES,
    });
    expect(MEMORY_DESCRIPTION.length).toBeGreaterThan(0);
    expect(MEMORY_SCHEMA.allowed_domains).toEqual([MEMORY_DESTINATION]);
    expect(Object.keys(actions)).toEqual(['search']);
    expect(actions.search?.destination).toBe(MEMORY_DESTINATION);
    expect(actions.search?.description.length).toBeGreaterThan(0);
    expect(actions.search?.input_schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
    });
    expect(MEMORY_RISK_CLASSES).toEqual({ search: 'read' });
    for (const risk of Object.values(MEMORY_RISK_CLASSES)) expect(TOOL_RISKS).toContain(risk);
  });

  it.each([
    ['a minimal input', ok],
    [
      'every source and a limit',
      { ...ok, sources: ['memory', 'history', 'files', 'skills'], limit: 20 },
    ],
    ['the longest query', { ...ok, query: 'a'.repeat(SEARCH_QUERY_MAX) }],
  ])('input schema accepts %s, as SearchInput does', (_name, value) => {
    expect(SearchInput.safeParse(value).success).toBe(true);
    expect(input.safeParse(value).success).toBe(true);
  });

  it.each([
    ['missing query', { sources: ['memory'] }],
    ['empty query', { ...ok, query: '' }],
    ['query over the limit', { ...ok, query: 'a'.repeat(SEARCH_QUERY_MAX + 1) }],
    ['missing sources', { query: 'x' }],
    ['empty sources', { query: 'x', sources: [] }],
    ['duplicate source', { query: 'x', sources: ['memory', 'memory'] }],
    ['unknown source', { query: 'x', sources: ['other'] }],
    ['sources that is no array', { query: 'x', sources: 'memory' }],
    ['limit 0', { ...ok, limit: 0 }],
    ['limit over 20', { ...ok, limit: 21 }],
    ['a fractional limit', { ...ok, limit: 1.5 }],
    ['an extra property', { ...ok, bogus: 1 }],
  ])('input schema refuses %s, as SearchInput does', (_name, value) => {
    expect(SearchInput.safeParse(value).success).toBe(false);
    expect(input.safeParse(value).success).toBe(false);
  });

  it('deep-equals the memory@1 seed in migration 0188', () => {
    expect(migrationSeed()).toEqual(seed);
  });

  it('is a first-party tool and a new-agent default, not setup-only', () => {
    expect(FIRST_PARTY_TOOL_IDS.at(-5)).toBe('memory');
    expect(FIRST_PARTY_TOOL_SEEDS.at(-5)?.id).toBe('memory');
    expect(DEFAULT_AGENT_TOOLS.find((t) => t.tool_id === 'memory')).toEqual({
      tool_id: 'memory',
      version: 1,
      actions: ['search'],
    });
    expect(SETUP_ONLY_TOOL_IDS).not.toContain('memory');
  });
});

describe('migration 0188', () => {
  it('sets the lock timeout before its first table, trigger or policy change', () => {
    const statements = SQL.replace(/^\s*--.*$/gm, '');
    const timeout = statements.indexOf("SET LOCAL lock_timeout = '5s';");
    const firstChange = statements.search(/ALTER TABLE|CREATE TRIGGER|DROP TRIGGER|ALTER POLICY/);
    expect(statements.trimStart().startsWith("SET LOCAL lock_timeout = '5s';")).toBe(true);
    expect(timeout).toBeGreaterThanOrEqual(0);
    expect(firstChange).toBeGreaterThan(timeout);
  });
});
