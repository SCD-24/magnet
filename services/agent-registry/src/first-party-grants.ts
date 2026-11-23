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

/** The action a default always-ask rule covers, and the rule's conditions as jsonb text. */
export interface DefaultAskRule {
  action: string;
  conditions: string;
}

/**
 * The default per-agent always-ask rule of each first-party tool that has one, keyed by tool id:
 * `delete` for files and routines, `start_program` for computer (a program outlives the call, so
 * starting one asks unless the user relaxes it). Each `conditions` must match, as jsonb, the shape
 * the registry_service RLS policies of migrations 0056, 0070 and 0101 admit.
 */
export const DEFAULT_ASK_RULES: ReadonlyMap<string, DefaultAskRule> = new Map([
  ['files', { action: 'delete', conditions: '{"tool_ref":"files@*:delete"}' }],
  ['routines', { action: 'delete', conditions: '{"tool_ref":"routines@*:delete"}' }],
  ['computer', { action: 'start_program', conditions: '{"tool_ref":"computer@*:start_program"}' }],
]);

/**
 * The first-party entries on the allowlist of one definition version, one per tool id (actions
 * are the union), in FIRST_PARTY_TOOL_IDS order. Actions are mapped through
 * FIRST_PARTY_ACTION_RENAMES (#835), so a stored spec that still names a renamed action syncs
 * under its new name and one that names a removed action loses it; the stored spec is untouched.
 * @param client - client scoped to the owner.
 * @param agentId - agent id.
 * @param version - definition version.
 * @param renames - renamed or removed actions; defaults to FIRST_PARTY_ACTION_RENAMES.
 * @returns the allowlisted first-party tools.
 */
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

/**
 * Fails loudly when a first-party allowlist entry names an action the tool does not have. The
 * Guard matches a grant's actions against the action of the tool_ref the runtime sends, and a
 * grant whose list lacks that action covers nothing (a NULL or unmatched list, #830), so a
 * misspelt or renamed action would be written as a grant that silently blocks the legitimate
 * call. The known actions of a tool are the keys of its seed's riskClasses (the same names the
 * runtime sends; a test in api-contract keeps them equal to the schema's actions).
 * @param entries - first-party allowlist entries, one per tool id.
 * @throws ConnectError FailedPrecondition `first_party_action_mismatch` naming every unknown action.
 */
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

/**
 * Keep an agent's policy grants for the first-party tools (web_fetch, web_search, files) equal
 * to the first-party entries of the allowlist of the definition `version`. The policy guard
 * allows a tool only when the agent has a grant for it, so an allowlist entry alone does not
 * let the agent call the tool. Runs in the caller's transaction, so the allowlist and its
 * grants change together or not at all. A grant for any other tool is left to syncToolGrants, and a
 * first-party grant that already exists (for instance set to `approve`) is kept as it is.
 * A newly inserted `files`, `routines` or `computer` grant also seeds the default agent-scope
 * always-ask rule of DEFAULT_ASK_RULES (`delete`, or `start_program` for computer), so every such
 * action asks the user (the Guard denies it outright for
 * unattended runs); the user may relax it per agent later, and a later sync does not resurrect a
 * rule the user removed because it only inserts alongside a newly inserted grant. Removing that
 * grant removes the default-shaped rule. registry_service may only insert or delete rules of
 * exactly those shapes (migrations 0056, 0070 and 0101).
 * Grants for user-registered and MCP tools are synced by the same call (syncToolGrants), which
 * is why this is the single entry point of the three call sites.
 * Each grant also carries the entry's actions in policy."grant".actions (#804), written by
 * setGrantActions, so a definition change that adds or removes an action updates the grant too.
 * A first-party entry naming an action the tool does not have fails the sync before any write
 * (assertFirstPartyActionsKnown), so the transaction rolls back instead of writing a grant that
 * blocks legitimate calls.
 * Concurrent syncs are safe: the partial unique index grant_first_party_key (migration 0056)
 * makes the second insert of a (user, agent, tool) a no-op instead of a duplicate.
 * @param client - client scoped to the owner.
 * @param agentId - agent id.
 * @param ownerId - agent owner; the grant rows belong to this user.
 * @param version - the definition version that is, or is becoming, the active one.
 * @param previous - the version that was active before this sync, or null for a new agent;
 *   syncToolGrants compares the two allowlists to seed rules for new or escalated actions.
 * @param renames - renamed or removed first-party actions (#835); defaults to
 *   FIRST_PARTY_ACTION_RENAMES. Only tests pass another map.
 */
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

/** Deletes the first-party grants not in `wanted`; returns the deleted tool ids. */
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

/** Inserts the missing `wanted` grants; returns the tool ids this call inserted. */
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

/** Deletes the default always-ask rule of `toolId`; a tool without one is a no-op. */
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

/** Inserts the default always-ask rule of `toolId`; a tool without one is a no-op. */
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
