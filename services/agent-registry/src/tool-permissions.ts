import { Code, ConnectError } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { ToolPermissionLevel } from '@magnet/guard-proto';
import type { ToolPermissionsResponseSchema } from '@magnet/guard-proto';
import { AGENT_TOOLS_MAX_ACTIONS, FIRST_PARTY_TOOL_IDS } from '@magnet/api-contract';
import type pg from 'pg';
import { z } from 'zod';
import { loadAgent } from './agents.js';
import { newId, notFound, parseInput, ulidSchema, userIdSchema } from './common.js';
import { DEFAULT_ASK_RULES } from './first-party-grants.js';
import { TOOL_REF_PART } from './tool-grants.js';

type PermissionsInit = MessageInitShape<typeof ToolPermissionsResponseSchema>;

const UNKNOWN_RISK = 'unknown';
const MAX_ACTIONS = AGENT_TOOLS_MAX_ACTIONS;
const FIRST_PARTY_MESSAGE =
  'built-in tool levels cannot be changed except files delete, routines delete and computer start_program';
const LEVELS = [
  ToolPermissionLevel.ALLOW,
  ToolPermissionLevel.ASK,
  ToolPermissionLevel.DENY,
] as const;

const getSchema = z.object({
  userId: userIdSchema,
  agentId: ulidSchema,
  toolId: z.string().min(1),
});
const setSchema = getSchema.extend({
  actions: z
    .array(
      z.object({
        action: z.string().min(1),
        level: z.number().refine((l) => (LEVELS as readonly number[]).includes(l), 'invalid level'),
      }),
    )
    .max(MAX_ACTIONS),
});

interface ToolEntry {
  version: number | null;
  actions: string[];
}

const refOf = (toolId: string, action: string): string => `${toolId}@*:${action}`;

async function loadEntry(
  client: pg.PoolClient,
  agentId: string,
  toolId: string,
): Promise<ToolEntry> {
  const agent = await loadAgent(client, agentId);
  const res = await client.query<{ version: number | null; actions: unknown }>(
    `SELECT CASE WHEN t->>'version' ~ '^[0-9]{1,9}$' THEN (t->>'version')::int END AS version,
            t->'actions' AS actions
       FROM registry.agent_definition d,
            jsonb_array_elements(
              CASE WHEN jsonb_typeof(d.spec->'tools') = 'array' THEN d.spec->'tools'
                   ELSE '[]'::jsonb END) AS t
      WHERE d.agent_id = $1 AND d.version = $2 AND t->>'tool_id' = $3`,
    [agentId, agent.active_definition_version, toolId],
  );
  if (res.rows.length === 0) throw notFound('tool');
  const actions = res.rows.flatMap((r) => (Array.isArray(r.actions) ? r.actions : []));
  return {
    version: res.rows[0]?.version ?? null,
    actions: [...new Set(actions.filter((a): a is string => typeof a === 'string'))],
  };
}

async function riskClasses(
  client: pg.PoolClient,
  toolId: string,
  version: number | null,
): Promise<Record<string, unknown>> {
  if (version === null) return {};
  const res = await client.query<{ risk_classes: Record<string, unknown> | null }>(
    `SELECT risk_classes FROM tools.tool_version WHERE tool_id = $1 AND version = $2`,
    [toolId, version],
  );
  return res.rows[0]?.risk_classes ?? {};
}

async function ruleLevels(
  client: pg.PoolClient,
  agentId: string,
  userId: string,
  refs: string[],
): Promise<Map<string, ToolPermissionLevel>> {
  const res = await client.query<{ tool_ref: string; mode: string }>(
    `SELECT conditions->>'tool_ref' AS tool_ref, mode FROM policy.policy_rule
      WHERE scope = 'agent' AND scope_ref = $1 AND user_id = $2
        AND created_from_approval_id IS NULL AND expires_at IS NULL
        AND (conditions - 'tool_ref') = '{}'::jsonb
        AND mode IN ('ask', 'deny') AND conditions->>'tool_ref' = ANY($3::text[])`,
    [agentId, userId, refs],
  );
  const levels = new Map<string, ToolPermissionLevel>();
  for (const r of res.rows) {
    if (levels.get(r.tool_ref) === ToolPermissionLevel.DENY) continue;
    levels.set(r.tool_ref, r.mode === 'deny' ? ToolPermissionLevel.DENY : ToolPermissionLevel.ASK);
  }
  return levels;
}

async function describe(
  client: pg.PoolClient,
  req: { userId: string; agentId: string; toolId: string },
  entry: ToolEntry,
): Promise<PermissionsInit> {
  const refs = entry.actions.map((a) => refOf(req.toolId, a));
  const levels = await ruleLevels(client, req.agentId, req.userId, refs);
  const risks = await riskClasses(client, req.toolId, entry.version);
  return {
    toolId: req.toolId,
    actions: entry.actions.map((action) => {
      const risk = risks[action];
      return {
        action,
        level: levels.get(refOf(req.toolId, action)) ?? ToolPermissionLevel.ALLOW,
        riskClass: typeof risk === 'string' && risk !== '' ? risk : UNKNOWN_RISK,
      };
    }),
  };
}

export async function getToolPermissionsTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<PermissionsInit> {
  const parsed = parseInput(getSchema, req);
  const entry = await loadEntry(client, parsed.agentId, parsed.toolId);
  await requireVisible(client, parsed.userId, parsed.toolId);
  return describe(client, parsed, entry);
}

function checkChanges(
  toolId: string,
  entry: ToolEntry,
  changes: { action: string; level: number }[],
): void {
  for (const c of changes) {
    if (!entry.actions.includes(c.action)) {
      throw new ConnectError(`action ${c.action} is not on the allowlist`, Code.InvalidArgument);
    }
    if (!TOOL_REF_PART.test(c.action)) {
      throw new ConnectError(`action ${c.action} cannot hold a level`, Code.InvalidArgument);
    }
  }
  if (!(FIRST_PARTY_TOOL_IDS as readonly string[]).includes(toolId)) return;
  const only = changes.every(
    (c) =>
      DEFAULT_ASK_RULES.get(toolId)?.action === c.action && c.level !== ToolPermissionLevel.DENY,
  );
  if (!only) throw new ConnectError(FIRST_PARTY_MESSAGE, Code.FailedPrecondition);
}

async function requireVisible(
  client: pg.PoolClient,
  userId: string,
  toolId: string,
): Promise<void> {
  if ((FIRST_PARTY_TOOL_IDS as readonly string[]).includes(toolId)) return;
  const res = await client.query<{ visible: boolean }>(
    'SELECT policy.registry_tool_visible($1, $2) AS visible',
    [toolId, userId],
  );
  if (res.rows[0]?.visible !== true || !TOOL_REF_PART.test(toolId)) throw notFound('tool');
}

async function applyChange(
  client: pg.PoolClient,
  req: { userId: string; agentId: string; toolId: string },
  change: { action: string; level: number },
): Promise<void> {
  const conditions = JSON.stringify({ tool_ref: refOf(req.toolId, change.action) });
  await client.query(
    `DELETE FROM policy.policy_rule
      WHERE scope = 'agent' AND scope_ref = $1 AND user_id = $2
        AND created_from_approval_id IS NULL AND expires_at IS NULL
        AND conditions = $3::jsonb`,
    [req.agentId, req.userId, conditions],
  );
  if (change.level === ToolPermissionLevel.ALLOW) return;
  const deny = change.level === ToolPermissionLevel.DENY;
  await client.query(
    `INSERT INTO policy.policy_rule (id, user_id, scope, scope_ref, conditions, mode, always_ask)
     VALUES ($1, $2, 'agent', $3, $4::jsonb, $5, $6)
     ON CONFLICT DO NOTHING`,
    [newId(), req.userId, req.agentId, conditions, deny ? 'deny' : 'ask', !deny],
  );
}

export async function setToolPermissionsTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<PermissionsInit> {
  const parsed = parseInput(setSchema, req);
  const entry = await loadEntry(client, parsed.agentId, parsed.toolId);
  checkChanges(parsed.toolId, entry, parsed.actions);
  await requireVisible(client, parsed.userId, parsed.toolId);
  for (const change of parsed.actions) await applyChange(client, parsed, change);
  return describe(client, parsed, entry);
}
