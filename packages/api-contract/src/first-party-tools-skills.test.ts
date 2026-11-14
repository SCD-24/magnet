import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SKILLS_RISK_CLASSES, SKILLS_SCHEMA } from './first-party-tools-skills.js';

// The skills@1 seed that migration 0157 last writes into tools.tool_version. The tool schema here
// must stay equal to it, so the test reads the JSON literal out of the committed migration.
const MIGRATION = new URL('../../../db/migrations/0157_guidance_round2_seeds.sql', import.meta.url);

const migrationLiteral = (variable: string): unknown => {
  const sql = readFileSync(MIGRATION, 'utf8');
  const match = new RegExp(
    `${variable} constant jsonb := \\$json\\$([\\s\\S]*?)\\$json\\$::jsonb`,
  ).exec(sql);
  if (!match) throw new Error(`no ${variable} literal in migration 0157`);
  return JSON.parse(match[1] ?? '');
};

const MIGRATION_SCHEMA = migrationLiteral('skills_schema');
const MIGRATION_RISK = migrationLiteral('skills_risk');

const actionsOf = (schema: unknown): Record<string, unknown> =>
  (schema as { actions: Record<string, unknown> }).actions;

describe('skills first-party tool', () => {
  it('schema deep-equals the skills@1 seed in migration 0157', () => {
    expect(SKILLS_SCHEMA).toEqual(MIGRATION_SCHEMA);
  });

  it('propose action deep-equals the migration 0157 propose action', () => {
    expect(actionsOf(SKILLS_SCHEMA).propose).toEqual(actionsOf(MIGRATION_SCHEMA).propose);
  });

  it('read action is unchanged from the migration seed', () => {
    expect(actionsOf(SKILLS_SCHEMA).read).toEqual(actionsOf(MIGRATION_SCHEMA).read);
  });

  it('risk class for propose is write-reversible and read stays read', () => {
    expect(SKILLS_RISK_CLASSES).toEqual({ read: 'read', propose: 'write-reversible' });
    expect(SKILLS_RISK_CLASSES).toEqual(MIGRATION_RISK);
  });
});
