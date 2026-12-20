import { FIRST_PARTY_TOOL_IDS } from '@magnet/api-contract';
import type pg from 'pg';
import { newId } from './common.js';

export interface AllowlistedTool {
  toolId: string;
  version: number;
  actions: string[];
}

const READ_RISK = 'read';
export const TOOL_REF_PART = /^[^@*:]+$/;

export function mergeEntries(
  rows: { tool_id: string; version: number | null; actions: unknown }[],
): AllowlistedTool[] {
  const byId = new Map<string, AllowlistedTool>();
  for (const r of rows) {
    const actions = Array.isArray(r.actions) ? r.actions.filter((a) => typeof a === 'string') : [];
    const known = byId.get(r.tool_id);
    byId.set(r.tool_id, {
      toolId: r.tool_id,
      version: known?.version ?? r.version ?? -1,
      actions: [...new Set([...(known?.actions ?? []), ...actions])],
    });
  }
  return [...byId.values()];
}

async function allowlistedTools(
  client: pg.PoolClient,
  agentId: string,
  version: number,
): Promise<AllowlistedTool[]> {
  const res = await client.query<{ tool_id: string; version: number | null; actions: unknown }>(
    `SELECT t->>'tool_id' AS tool_id,
            CASE WHEN t->>'version' ~ '^[0-9]{1,9}$' THEN (t->>'version')::int END AS version,
            t->'actions' AS actions
       FROM registry.agent_definition d,
            jsonb_array_elements(
              CASE WHEN jsonb_typeof(d.spec->'tools') = 'array' THEN d.spec->'tools'
                   ELSE '[]'::jsonb END) AS t
      WHERE d.agent_id = $1 AND d.version = $2 AND t->>'tool_id' IS NOT NULL
        AND NOT (t->>'tool_id' = ANY($3::text[]))`,
    [agentId, version, [...FIRST_PARTY_TOOL_IDS]],
  );
  return mergeEntries(res.rows);
}

export async function syncToolGrants(
  client: pg.PoolClient,
  agentId: string,
  ownerId: string,
  version: number,
  previous: number | null,
): Promise<void> {
  const tools = await allowlistedTools(client, agentId, version);
  const before = previous === null ? [] : await allowlistedTools(client, agentId, previous);
  const removed = await removeToolGrants(client, agentId, ownerId, tools);
  await deleteToolRules(client, agentId, ownerId, removed);
  const added = await addToolGrants(client, agentId, ownerId, tools);
  await setGrantActions(client, agentId, ownerId, tools);
  const visible = await visibleToolIds(client, ownerId, tools);
  for (const tool of tools.filter((t) => visible.includes(t.toolId))) {
    const prior = added.includes(tool.toolId)
      ? undefined
      : before.find((b) => b.toolId === tool.toolId);
    for (const ref of await askRefs(client, ownerId, tool, prior)) {
      await insertAskRule(client, agentId, ownerId, ref);
    }
  }
}

export async function setGrantActions(
  client: pg.PoolClient,
  agentId: string,
  ownerId: string,
  tools: AllowlistedTool[],
): Promise<void> {
  if (tools.length === 0) return;
  const wanted = tools.map((t) => ({ tool_id: t.toolId, actions: t.actions }));
  await client.query(
    `UPDATE policy."grant" g
        SET actions = w.actions
       FROM (SELECT x.tool_id, ARRAY(SELECT jsonb_array_elements_text(x.actions)) AS actions
               FROM jsonb_to_recordset($3::jsonb) AS x(tool_id text, actions jsonb)) w
      WHERE g.agent_id = $1 AND g.user_id = $2 AND g.tool_id = w.tool_id
        AND (g.actions IS NULL OR NOT (g.actions @> w.actions AND g.actions <@ w.actions))`,
    [agentId, ownerId, JSON.stringify(wanted)],
  );
}

async function removeToolGrants(
  client: pg.PoolClient,
  agentId: string,
  ownerId: string,
  tools: AllowlistedTool[],
): Promise<string[]> {
  const res = await client.query<{ tool_id: string }>(
    `DELETE FROM policy."grant" g
      WHERE g.agent_id = $1 AND g.user_id = $2 AND g.tool_id IS NOT NULL
        AND NOT (g.tool_id = ANY($3::text[])) AND NOT (g.tool_id = ANY($4::text[]))
        AND EXISTS (SELECT 1 FROM tools.tool t
                     WHERE t.id = g.tool_id AND (t.owner_id IS NULL OR t.owner_id = $2))
      RETURNING g.tool_id`,
    [agentId, ownerId, [...FIRST_PARTY_TOOL_IDS], tools.map((t) => t.toolId)],
  );
  return res.rows.map((r) => r.tool_id);
}

async function deleteToolRules(
  client: pg.PoolClient,
  agentId: string,
  ownerId: string,
  toolIds: string[],
): Promise<void> {
  if (toolIds.length === 0) return;
  await client.query(
    `DELETE FROM policy.policy_rule r
      WHERE r.scope = 'agent' AND r.scope_ref = $1 AND r.user_id = $2
        AND r.created_from_approval_id IS NULL AND r.expires_at IS NULL
        AND (r.conditions - 'tool_ref') = '{}'::jsonb
        AND EXISTS (SELECT 1 FROM unnest($3::text[]) AS w(tool_id)
                     WHERE starts_with(r.conditions->>'tool_ref', w.tool_id || '@*:'))`,
    [agentId, ownerId, toolIds],
  );
}

async function visibleToolIds(
  client: pg.PoolClient,
  ownerId: string,
  tools: AllowlistedTool[],
): Promise<string[]> {
  const res = await client.query<{ id: string }>(
    `SELECT t.id FROM tools.tool t
      WHERE t.id = ANY($1::text[]) AND (t.owner_id IS NULL OR t.owner_id = $2)`,
    [tools.map((t) => t.toolId), ownerId],
  );
  return res.rows.map((r) => r.id).filter((id) => TOOL_REF_PART.test(id));
}

async function addToolGrants(
  client: pg.PoolClient,
  agentId: string,
  ownerId: string,
  tools: AllowlistedTool[],
): Promise<string[]> {
  const res = await client.query<{ tool_id: string }>(
    `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id)
     SELECT $1::public.ulid, w.tool_id, 'allow', $2::public.ulid
       FROM unnest($3::text[]) AS w(tool_id)
      WHERE EXISTS (SELECT 1 FROM tools.tool t
                     WHERE t.id = w.tool_id AND (t.owner_id IS NULL OR t.owner_id = $2))
     ON CONFLICT DO NOTHING
     RETURNING tool_id`,
    [agentId, ownerId, tools.map((t) => t.toolId)],
  );
  return res.rows.map((r) => r.tool_id);
}

async function riskClasses(
  client: pg.PoolClient,
  ownerId: string,
  toolId: string,
  version: number,
): Promise<Record<string, unknown>> {
  const res = await client.query<{ risk_classes: Record<string, unknown> | null }>(
    `SELECT risk_classes FROM tools.tool_version
      WHERE tool_id = $1 AND version = $2 AND (user_id IS NULL OR user_id = $3)`,
    [toolId, version, ownerId],
  );
  return res.rows[0]?.risk_classes ?? {};
}

async function askRefs(
  client: pg.PoolClient,
  ownerId: string,
  tool: AllowlistedTool,
  prior: AllowlistedTool | undefined,
): Promise<string[]> {
  const classes = await riskClasses(client, ownerId, tool.toolId, tool.version);
  const old = prior ? await riskClasses(client, ownerId, prior.toolId, prior.version) : {};
  const escalated = (a: string): boolean =>
    !prior || !prior.actions.includes(a) || old[a] === READ_RISK;
  return tool.actions
    .filter((a) => classes[a] !== READ_RISK && TOOL_REF_PART.test(a) && escalated(a))
    .map((a) => `${tool.toolId}@*:${a}`);
}

async function insertAskRule(
  client: pg.PoolClient,
  agentId: string,
  ownerId: string,
  ref: string,
): Promise<void> {
  await client.query(
    `INSERT INTO policy.policy_rule (id, user_id, scope, scope_ref, conditions, mode, always_ask)
     SELECT $1::public.ulid, $2::public.ulid, 'agent', $3::text, $4::jsonb, 'ask', true
      WHERE NOT EXISTS (
        SELECT 1 FROM policy.policy_rule r
         WHERE r.user_id = $2 AND r.scope = 'agent' AND r.scope_ref = $3
           AND r.conditions = $4::jsonb)`,
    [newId(), ownerId, agentId, JSON.stringify({ tool_ref: ref })],
  );
}
