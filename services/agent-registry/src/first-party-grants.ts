import { Code, ConnectError } from '@connectrpc/connect';
import {
  FIRST_PARTY_ACTION_RENAMES,
  FIRST_PARTY_TOOL_IDS,
  FIRST_PARTY_TOOL_SEEDS,
  renameFirstPartyActions,
} from '@magnet/api-contract';
import type { FirstPartyActionRenames } from '@magnet/api-contract';
import type pg from 'pg';
import { newId } from './common.js';
import { mergeEntries, setGrantActions, syncToolGrants } from './tool-grants.js';
import type { AllowlistedTool } from './tool-grants.js';

export interface DefaultAskRule {
  action: string;
  conditions: string;
}

export const DEFAULT_ASK_RULES: ReadonlyMap<string, DefaultAskRule> = new Map([
  ['files', { action: 'delete', conditions: '{"tool_ref":"files@*:delete"}' }],
  ['routines', { action: 'delete', conditions: '{"tool_ref":"routines@*:delete"}' }],
  ['computer', { action: 'start_program', conditions: '{"tool_ref":"computer@*:start_program"}' }],
]);

export async function allowlistedFirstParty(
  client: pg.PoolClient,
  agentId: string,
  version: number,
  renames: FirstPartyActionRenames = FIRST_PARTY_ACTION_RENAMES,
): Promise<AllowlistedTool[]> {
  const res = await client.query<{ tool_id: string; version: number | null; actions: unknown }>(
    `SELECT t->>'tool_id' AS tool_id,
            CASE WHEN t->>'version' ~ '^[0-9]{1,9}$' THEN (t->>'version')::int END AS version,
            t->'actions' AS actions
       FROM registry.agent_definition d,
            jsonb_array_elements(
              CASE WHEN jsonb_typeof(d.spec->'tools') = 'array' THEN d.spec->'tools'
                   ELSE '[]'::jsonb END) AS t
      WHERE d.agent_id = $1 AND d.version = $2`,
    [agentId, version],
  );
  const merged = mergeEntries(res.rows.filter((r) => r.tool_id !== null));
  return FIRST_PARTY_TOOL_IDS.flatMap((id) =>
    merged
      .filter((t) => t.toolId === id)
      .map((t) => ({ ...t, actions: renameFirstPartyActions(id, t.actions, renames) })),
  );
}

export function assertFirstPartyActionsKnown(entries: readonly AllowlistedTool[]): void {
  const bad: string[] = [];
  for (const entry of entries) {
    const known = Object.keys(
      FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === entry.toolId)?.riskClasses ?? {},
    );
    for (const action of entry.actions) {
      if (!known.includes(action)) bad.push(entry.toolId + ':' + action);
    }
  }
  if (bad.length > 0) {
    throw new ConnectError(
      'first_party_action_mismatch: the allowlist names actions the first-party tool does not have (' +
        bad.join(', ') +
        '); a grant for them would block the legitimate calls',
      Code.FailedPrecondition,
    );
  }
}

export async function syncFirstPartyGrants(
  client: pg.PoolClient,
  agentId: string,
  ownerId: string,
  version: number,
  previous: number | null,
  renames: FirstPartyActionRenames = FIRST_PARTY_ACTION_RENAMES,
): Promise<void> {
  const entries = await allowlistedFirstParty(client, agentId, version, renames);
  assertFirstPartyActionsKnown(entries);
  const wanted = entries.map((t) => t.toolId);
  const removed = await removeGrants(client, agentId, ownerId, wanted);
  for (const toolId of removed) await deleteDefaultAskRule(client, agentId, ownerId, toolId);
  const added = await addGrants(client, agentId, ownerId, wanted);
  for (const toolId of added) await insertDefaultAskRule(client, agentId, ownerId, toolId);
  await setGrantActions(client, agentId, ownerId, entries);
  await syncToolGrants(client, agentId, ownerId, version, previous);
}

async function removeGrants(
  client: pg.PoolClient,
  agentId: string,
  ownerId: string,
  wanted: string[],
): Promise<string[]> {
  const res = await client.query<{ tool_id: string }>(
    `DELETE FROM policy."grant"
      WHERE agent_id = $1 AND user_id = $2
        AND tool_id = ANY($3::text[]) AND NOT (tool_id = ANY($4::text[]))
      RETURNING tool_id`,
    [agentId, ownerId, [...FIRST_PARTY_TOOL_IDS], wanted],
  );
  return res.rows.map((r) => r.tool_id);
}

async function addGrants(
  client: pg.PoolClient,
  agentId: string,
  ownerId: string,
  wanted: string[],
): Promise<string[]> {
  const res = await client.query<{ tool_id: string }>(
    `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id)
     SELECT $1::public.ulid, w.tool_id, 'allow', $2::public.ulid
       FROM unnest($3::text[]) AS w(tool_id)
     ON CONFLICT DO NOTHING
     RETURNING tool_id`,
    [agentId, ownerId, wanted],
  );
  return res.rows.map((r) => r.tool_id);
}

async function deleteDefaultAskRule(
  client: pg.PoolClient,
  agentId: string,
  ownerId: string,
  toolId: string,
): Promise<void> {
  const conditions = DEFAULT_ASK_RULES.get(toolId)?.conditions;
  if (conditions === undefined) return;
  await client.query(
    `DELETE FROM policy.policy_rule
      WHERE scope = 'agent' AND scope_ref = $1 AND user_id = $2
        AND created_from_approval_id IS NULL AND always_ask AND mode = 'ask'
        AND conditions = $3::jsonb`,
    [agentId, ownerId, conditions],
  );
}

async function insertDefaultAskRule(
  client: pg.PoolClient,
  agentId: string,
  ownerId: string,
  toolId: string,
): Promise<void> {
  const conditions = DEFAULT_ASK_RULES.get(toolId)?.conditions;
  if (conditions === undefined) return;
  await client.query(
    `INSERT INTO policy.policy_rule (id, user_id, scope, scope_ref, conditions, mode, always_ask)
     VALUES ($1, $2, 'agent', $3, $4::jsonb, 'ask', true)
     ON CONFLICT DO NOTHING`,
    [newId(), ownerId, agentId, conditions],
  );
}
