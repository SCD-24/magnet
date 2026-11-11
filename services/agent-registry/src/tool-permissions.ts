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

/** Risk class reported for an action the catalogue has no class for. */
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

/** The allowlist entry of one tool on the active definition. */
interface ToolEntry {
  version: number | null;
  actions: string[];
}

const refOf = (toolId: string, action: string): string => `${toolId}@*:${action}`;

/** The allowlist entry for `toolId` on the agent's active definition; NotFound when absent. */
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

/** Risk class per action of the allowlisted tool version; {} when the version is unknown. */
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

/** Level per tool_ref from the registry-shaped rules of the agent; deny wins over ask. */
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

/**
 * The permission level of each action on the active-definition allowlist of one tool of an agent.
 * A level comes from the agent's registry-shaped per-action rules (agent scope, no approval, no
 * expiry, conditions exactly {"tool_ref":"<tool_id>@*:<action>"}): a deny rule wins over an ask
 * rule, and no rule means allow. risk_class is the class in tools.tool_version for the
 * allowlisted version, or "unknown" when there is none. Works for built-in tools too (files and
 * routines delete and computer start_program are ask by default).
 * @param client - client scoped to the acting user.
 * @param req - request: userId, agentId, toolId.
 * @returns the tool's actions with level and risk class.
 * @throws ConnectError NotFound for an unknown agent, another user's agent, a tool that is not
 *   on the allowlist or a non-built-in tool with no catalogue row visible to the user.
 */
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

/** NotFound unless a non-first-party tool has a tools.tool row visible to the user (0064 rule). */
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

/**
 * Set the permission level of the listed actions of one tool of an agent, leaving the other
 * actions unchanged, and return the levels of all the tool's allowlisted actions. Levels map to
 * rules: allow = no rule, ask = an always-ask rule, deny = a deny rule; setting an action
 * deletes its existing registry-shaped rule and inserts the new one, all in the caller's
 * transaction. Grants are not touched (the allowlist sync owns them).
 * Built-in (first-party) tools: the registry may only toggle the default delete rule of a tool
 * that has one (files, routines), so the only accepted change is action "delete" of such a tool
 * at allow or ask; any other change to a built-in tool is FailedPrecondition (FIRST_PARTY_MESSAGE).
 * A concurrent Set that already inserted the same rule makes the insert a no-op (the files
 * delete rule has a unique index, migration 0056).
 * @param client - client scoped to the acting user.
 * @param req - request: userId, agentId, toolId, actions (action, level).
 * @returns the tool's actions with their levels after the change.
 * @throws ConnectError NotFound (unknown or foreign agent, tool not on the allowlist, a
 *   non-built-in tool with no catalogue row visible to the user), InvalidArgument (action not on
 *   the allowlist or containing '@', '*' or ':', level UNSPECIFIED), FailedPrecondition
 *   (built-in tool change other than a files or routines delete).
 */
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
