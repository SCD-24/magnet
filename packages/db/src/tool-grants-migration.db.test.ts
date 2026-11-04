import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  B,
  asTenant,
  dbUrl,
  expectDenied,
  PG_UNIQUE_VIOLATION,
  randomUlid,
} from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';

const RLS_VIOLATION = '42501';
const MIGRATION_FILE = '0064_tool_grants.sql';
/** Advisory-lock key of migrate.ts, so a re-apply here never interleaves with a migrator. */
const MIGRATION_LOCK_KEY = 7_421_001;
const GRANT_SQL = `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id)
  VALUES ($1, $2, 'allow', $3)`;
const RULE_SQL = `INSERT INTO policy.policy_rule
  (id, user_id, scope, scope_ref, conditions, mode, always_ask, created_from_approval_id)
  VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`;
const MAILER_RISK = { read: 'read', send: 'write-reversible' };

/** Conditions of a per-action rule, as the registry writes them. */
const toolRef = (toolId: string, action: string): string =>
  JSON.stringify({ tool_ref: `${toolId}@*:${action}` });

describe.skipIf(!dbUrl)('tool grants migration 0064 (integration)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  async function asRole(role: string, user: string): Promise<void> {
    await c.query('RESET ROLE');
    await asTenant(c, user);
    await c.query(`SET LOCAL ROLE ${role}`);
  }

  async function inTx(fn: () => Promise<void>): Promise<void> {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  }

  /** Registers a tool owned by `owner` (as tool-mcp-registry does); returns its ULID id. */
  async function registerTool(owner: string, risk: object = MAILER_RISK): Promise<string> {
    const id = randomUlid();
    await asRole('tool_registry_service', owner);
    await c.query(
      "INSERT INTO tools.tool (id, owner_id, kind, name) VALUES ($1, $2, 'http', 'mailer')",
      [id, owner],
    );
    await c.query(
      `INSERT INTO tools.tool_version
         (tool_id, version, user_id, schema, risk_classes, description, lint_status,
          redteam_status, status)
       VALUES ($1, 1, $2, '{}', $3::jsonb, 'Send mail', 'passed', 'passed', 'approved')`,
      [id, owner, JSON.stringify(risk)],
    );
    return id;
  }

  /** Inserts a rule as the current role. */
  function rule(args: {
    user?: string;
    scope?: string;
    agent: string | null;
    conditions: string;
    mode: string;
    alwaysAsk: boolean;
    approval?: string | null;
  }): unknown[] {
    const { user = A, scope = 'agent', approval = null } = args;
    return [
      randomUlid(),
      user,
      scope,
      args.agent,
      args.conditions,
      args.mode,
      args.alwaysAsk,
      approval,
    ];
  }

  it('lets the registry insert and delete a grant for a tool the user owns', async () => {
    await inTx(async () => {
      const tool = await registerTool(A);
      const agent = randomUlid();
      await asRole('registry_service', A);
      await c.query(GRANT_SQL, [agent, tool, A]);
      await expectDenied(c, GRANT_SQL, [agent, tool, A], PG_UNIQUE_VIOLATION);
      const again = await c.query(`${GRANT_SQL} ON CONFLICT DO NOTHING`, [agent, tool, A]);
      expect(again.rowCount).toBe(0);
      const del = await c.query('DELETE FROM policy."grant" WHERE agent_id = $1', [agent]);
      expect(del.rowCount).toBe(1);
    });
  });

  it('refuses a registry grant for a NULL tool, another user’s tool or an unknown tool', async () => {
    await inTx(async () => {
      const foreign = await registerTool(B);
      const agent = randomUlid();
      await asRole('registry_service', A);
      for (const tool of [null, foreign, randomUlid()]) {
        await expectDenied(c, GRANT_SQL, [agent, tool, A], RLS_VIOLATION);
      }
    });
  });

  it('treats catalogue and own tools as visible, and no other', async () => {
    await inTx(async () => {
      const own = await registerTool(A);
      const foreign = await registerTool(B);
      await asRole('registry_service', A);
      const res = await c.query<{ v: boolean[] }>(
        `SELECT ARRAY[policy.registry_tool_visible('web_fetch', $1),
                      policy.registry_tool_visible($2, $1),
                      policy.registry_tool_visible($3, $1),
                      policy.registry_tool_visible($4, $1)] AS v`,
        [A, own, foreign, randomUlid()],
      );
      expect(res.rows[0]?.v).toEqual([true, true, false, false]);
    });
  });

  it('lets the registry read only the catalogue columns it needs', async () => {
    await inTx(async () => {
      const tool = await registerTool(A);
      await asRole('registry_service', A);
      const v = await c.query(
        `SELECT tool_id, version, user_id, risk_classes, status FROM tools.tool_version
          WHERE tool_id = $1 AND (user_id IS NULL OR user_id = $2)`,
        [tool, A],
      );
      expect(v.rows).toEqual([
        { tool_id: tool, version: 1, user_id: A, risk_classes: MAILER_RISK, status: 'approved' },
      ]);
      await expectDenied(c, 'SELECT schema FROM tools.tool_version', [], RLS_VIOLATION);
      await expectDenied(c, 'SELECT name FROM tools.tool', [], RLS_VIOLATION);
    });
  });

  it('lets the registry insert and delete the per-action ask and deny rules', async () => {
    await inTx(async () => {
      const tool = await registerTool(A);
      const agent = randomUlid();
      await asRole('registry_service', A);
      const send = toolRef(tool, 'send');
      await c.query(RULE_SQL, rule({ agent, conditions: send, mode: 'ask', alwaysAsk: true }));
      await c.query(RULE_SQL, rule({ agent, conditions: send, mode: 'deny', alwaysAsk: false }));
      await c.query(
        RULE_SQL,
        rule({ agent, conditions: toolRef('files', 'delete'), mode: 'ask', alwaysAsk: true }),
      );
      const del = await c.query('DELETE FROM policy.policy_rule WHERE scope_ref = $1', [agent]);
      expect(del.rowCount).toBe(3);
    });
  });

  it('refuses every other rule shape', async () => {
    await inTx(async () => {
      const tool = await registerTool(A);
      const foreign = await registerTool(B);
      const agent = randomUlid();
      await asRole('registry_service', A);
      const send = toolRef(tool, 'send');
      const ask = { agent, mode: 'ask', alwaysAsk: true };
      const cases = [
        rule({ ...ask, conditions: toolRef('files', 'write') }),
        rule({ ...ask, conditions: toolRef('web_fetch', 'fetch'), mode: 'deny' }),
        rule({ ...ask, conditions: toolRef(randomUlid(), 'send') }),
        rule({ ...ask, conditions: toolRef(foreign, 'send') }),
        rule({ ...ask, conditions: toolRef(tool, '*') }),
        rule({ ...ask, conditions: JSON.stringify({ tool_ref: `${tool}@1:send` }) }),
        rule({ ...ask, conditions: JSON.stringify({ tool_ref: `${tool}@*:send`, args: [] }) }),
        rule({ ...ask, conditions: send, mode: 'allow' }),
        rule({ ...ask, conditions: send, alwaysAsk: false }),
        rule({ ...ask, conditions: send, scope: 'user' }),
        rule({ ...ask, conditions: send, agent: null }),
        rule({ ...ask, conditions: send, approval: randomUlid() }),
        rule({ ...ask, conditions: send, user: B }),
      ];
      for (const args of cases) await expectDenied(c, RULE_SQL, args, RLS_VIOLATION);
    });
  });

  it('does not let the registry delete a rule of another shape', async () => {
    await inTx(async () => {
      const tool = await registerTool(A);
      const agent = randomUlid();
      await asRole('policy_owner', A);
      const args = { agent, conditions: toolRef(tool, 'send') };
      await c.query(RULE_SQL, rule({ ...args, mode: 'allow', alwaysAsk: false }));
      await c.query(
        RULE_SQL,
        rule({ ...args, mode: 'ask', alwaysAsk: true, approval: randomUlid() }),
      );
      await asRole('registry_service', A);
      const del = await c.query('DELETE FROM policy.policy_rule WHERE scope_ref = $1', [agent]);
      expect(del.rowCount).toBe(0);
    });
  });

  /** Creates the owner user row and an agent whose active definition (2) allows `tools`. */
  async function createAgent(status: string, tools: object[]): Promise<string> {
    const agent = randomUlid();
    await c.query('RESET ROLE');
    await asTenant(c, A);
    await c.query(
      'INSERT INTO registry."user" (id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [A, `tg-${A}`],
    );
    await c.query(
      'INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, $3, 2)',
      [agent, A, status],
    );
    const spec = (t: object[]): string =>
      JSON.stringify({
        instructions: 'Send the weekly report.',
        model_class: 'coordinator',
        tools: t,
      });
    await c.query(
      'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, $2), ($1, 2, $3)',
      [agent, spec([]), spec(tools)],
    );
    return agent;
  }

  async function reapply(): Promise<void> {
    await c.query('RESET ROLE');
    await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    await c.query(readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8'));
  }

  async function policyRows(agent: string): Promise<{ grants: unknown[]; rules: unknown[] }> {
    await asRole('policy_owner', A);
    const grants = await c.query(
      'SELECT tool_id, mode FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id',
      [agent],
    );
    const rules = await c.query(
      `SELECT conditions ->> 'tool_ref' AS ref, scope, mode, always_ask, created_from_approval_id,
              expires_at
         FROM policy.policy_rule WHERE scope_ref = $1 ORDER BY 1`,
      [agent],
    );
    return { grants: grants.rows, rules: rules.rows };
  }

  it('backfills the allow grant and ask rules of active allowlists, and re-applies cleanly', async () => {
    await inTx(async () => {
      const tool = await registerTool(A);
      const foreign = await registerTool(B);
      const agent = await createAgent('active', [
        { tool_id: tool, version: 1, actions: ['read', 'send', 'archive'] },
        { tool_id: 'files', version: 1, actions: ['read', 'write', 'list', 'delete'] },
        { tool_id: foreign, version: 1, actions: ['send'] },
        { tool_id: randomUlid(), version: 1, actions: ['send'] },
      ]);
      await reapply();
      const ask = { scope: 'agent', mode: 'ask', always_ask: true };
      const expected = {
        grants: [{ tool_id: tool, mode: 'allow' }],
        rules: [
          { ref: `${tool}@*:archive`, ...ask, created_from_approval_id: null, expires_at: null },
          { ref: `${tool}@*:send`, ...ask, created_from_approval_id: null, expires_at: null },
        ],
      };
      expect(await policyRows(agent)).toEqual(expected);
      await reapply();
      expect(await policyRows(agent)).toEqual(expected);
    });
  });

  it('backfills nothing for a read-only tool or a definition that is not active', async () => {
    await inTx(async () => {
      const reader = await registerTool(A, { read: 'read' });
      const agent = await createAgent('active', [
        { tool_id: reader, version: 1, actions: ['read'] },
      ]);
      const stale = randomUlid();
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query(
        'INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, $3, 1)',
        [stale, A, 'active'],
      );
      await c.query(
        'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 2, $2)',
        [
          stale,
          JSON.stringify({
            instructions: 'x',
            tools: [{ tool_id: reader, version: 1, actions: ['read'] }],
          }),
        ],
      );
      await reapply();
      expect(await policyRows(agent)).toEqual({
        grants: [{ tool_id: reader, mode: 'allow' }],
        rules: [],
      });
      expect(await policyRows(stale)).toEqual({ grants: [], rules: [] });
    });
  });

  it('purges the per-action rules of an archived agent and keeps approval rules', async () => {
    await inTx(async () => {
      const tool = await registerTool(A);
      const agent = await createAgent('archived', []);
      await asRole('policy_owner', A);
      const send = toolRef(tool, 'send');
      await c.query(RULE_SQL, rule({ agent, conditions: send, mode: 'ask', alwaysAsk: true }));
      await c.query(RULE_SQL, rule({ agent, conditions: send, mode: 'deny', alwaysAsk: false }));
      const approval = randomUlid();
      await c.query(
        RULE_SQL,
        rule({ agent, conditions: send, mode: 'allow', alwaysAsk: false, approval }),
      );
      await asRole('registry_service', A);
      const out = await c.query<{ outcome: string }>(
        'SELECT registry.purge_agent($1, $2) AS outcome',
        [agent, randomUlid()],
      );
      expect(out.rows[0]?.outcome).toBe('deleted');
      const left = await policyRows(agent);
      expect(left.rules).toEqual([
        expect.objectContaining({ mode: 'allow', created_from_approval_id: approval }),
      ]);
    });
  });
});
