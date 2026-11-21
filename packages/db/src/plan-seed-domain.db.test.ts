import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import { describe, expect, it } from 'vitest';
import { dbUrl, inTx, reapplyMigrationSql } from './__fixtures__/db.js';
import { planTx } from './__fixtures__/plan.js';
import { migrationsDir } from './migrate.js';

// The registry's risk lookup (services/tool-mcp-registry/src/tool-risk.ts, allowedDomains) hands the
// Guard the seeded schema's top-level `allowed_domains`, and the Guard treats a plan call as internal
// only when that list is exactly ['internal:plan']. These assertions read the rows the migrations seed.
const PLAN_DOMAIN = 'internal:plan';
const READ_ACTIONS = ['show'];
const WRITE_ACTIONS = [
  'create',
  'update',
  'task',
  'verify',
  'review',
  'record_review',
  'finding',
  'map',
  'checks',
  'ship',
  'state',
  'note',
  'decision',
];

interface PlanVersionRow {
  kind: string;
  owner_id: string | null;
  user_id: string | null;
  status: string;
  schema: { allowed_domains?: unknown; actions?: Record<string, { destination?: unknown }> };
  risk_classes: Record<string, string>;
}

describe.skipIf(!dbUrl)('plan tool seed: allowed domain and risk classes (integration)', () => {
  it('seeds an approved global plan version 1 bound to internal:plan only', async () => {
    await inTx(async (c) => {
      const res = await c.query<PlanVersionRow>(
        `SELECT t.kind, t.owner_id, v.user_id, v.status, v.schema, v.risk_classes
           FROM tools.tool t JOIN tools.tool_version v ON v.tool_id = t.id
          WHERE t.name = 'plan' AND v.version = 1`,
      );
      expect(res.rows).toHaveLength(1);
      const row = res.rows[0]!;
      expect(row).toMatchObject({ kind: 'builtin', owner_id: null, user_id: null });
      expect(row.status).toBe('approved');
      expect(row.schema.allowed_domains).toEqual([PLAN_DOMAIN]);

      const actions = row.schema.actions ?? {};
      expect(Object.keys(actions).sort()).toEqual([...READ_ACTIONS, ...WRITE_ACTIONS].sort());
      for (const [name, def] of Object.entries(actions)) {
        expect({ name, destination: def.destination }).toEqual({ name, destination: PLAN_DOMAIN });
      }

      const expectedRisk = Object.fromEntries([
        ...READ_ACTIONS.map((a) => [a, 'read']),
        ...WRITE_ACTIONS.map((a) => [a, 'write-reversible']),
      ]);
      expect(row.risk_classes).toEqual(expectedRisk);

      const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'plan');
      expect(row.schema).toEqual(seed?.schema);
      expect(row.risk_classes).toEqual(seed?.riskClasses);
    });
  });

  // Each reseed migration rewrites the whole row, so an earlier one re-applied alone regresses it to
  // its own schema. The row equals the seed only once the chain is replayed in order up to the last.
  it('keeps the seeded row equal to the seed when the reseed migrations are replayed and 0215 is applied twice', () =>
    planTx(async (c) => {
      const sql = (file: string): string => readFileSync(resolve(migrationsDir, file), 'utf8');
      const readPlan = async (): Promise<PlanVersionRow> => {
        const res = await c.query<PlanVersionRow>(
          `SELECT t.kind, t.owner_id, v.user_id, v.status, v.schema, v.risk_classes
           FROM tools.tool t JOIN tools.tool_version v ON v.tool_id = t.id
          WHERE t.name = 'plan' AND v.version = 1`,
        );
        expect(res.rows).toHaveLength(1);
        return res.rows[0]!;
      };
      const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'plan');

      await reapplyMigrationSql(c, sql('0197_plan_tool_check_runs.sql'));
      await reapplyMigrationSql(c, sql('0197_plan_tool_check_runs.sql'));
      const afterEarlier = await readPlan();
      expect(afterEarlier.schema).not.toEqual(seed?.schema);

      await reapplyMigrationSql(c, sql('0206_plan_tool_pr_report.sql'));
      await reapplyMigrationSql(c, sql('0206_plan_tool_pr_report.sql'));
      const afterPrReport = await readPlan();
      expect(afterPrReport.schema).not.toEqual(seed?.schema);

      await reapplyMigrationSql(c, sql('0215_plan_tool_repo_standards.sql'));
      await reapplyMigrationSql(c, sql('0215_plan_tool_repo_standards.sql'));
      const row = await readPlan();
      expect(row.schema).toEqual(seed?.schema);
      expect(row.risk_classes).toEqual(seed?.riskClasses);
      const verify = row.schema.actions?.['verify'] as { input_schema: { required: string[] } };
      expect(verify.input_schema.required).toEqual(['plan', 'scope']);
      const ship = row.schema.actions?.['ship'] as {
        input_schema: { properties: Record<string, unknown> };
      };
      expect(ship.input_schema.properties).toHaveProperty('pr');
      const update = row.schema.actions?.['update'] as {
        input_schema: { properties: Record<string, { additionalProperties?: boolean }> };
      };
      expect(update.input_schema.properties['repo_standards']?.additionalProperties).toBe(false);
      expect(row.risk_classes).toEqual(afterPrReport.risk_classes);
    }));
});
