/**
 * The registry's runtime view of an agent: the row read for the Agents service (the agent joined
 * with its definition fields) and its mapping to the wire message.
 */

/** Runtime agent row: the agent joined with its definition fields. */
export interface RuntimeAgentRow {
  id: string;
  handle: string | null;
  status: string | null;
  definition_version: number | null;
  instructions: string | null;
  model_class: string | null;
  model_provider: string | null;
  model_id: string | null;
  name: string | null;
  description: string | null;
  tools: ToolSpecRow[] | null;
  can_delegate_to: string[] | null;
  spawn_disabled: boolean | null;
  effort?: string | null;
}

interface ToolSpecRow {
  tool_id?: unknown;
  version?: unknown;
  actions?: unknown;
}

interface ToolRef {
  toolId: string;
  version: number;
  actions: string[];
}

function toToolRefs(tools: ToolSpecRow[] | null): ToolRef[] {
  if (!Array.isArray(tools)) return [];
  return tools.map((t) => ({
    toolId: typeof t.tool_id === 'string' ? t.tool_id : '',
    version: typeof t.version === 'number' ? t.version : 0,
    actions: Array.isArray(t.actions)
      ? t.actions.filter((a): a is string => typeof a === 'string')
      : [],
  }));
}

/** Runtime view query: each agent with its active definition; callers append WHERE and ORDER. */
export const SELECT_AGENT = `SELECT a.id, a.handle, a.status,
  d.version AS definition_version,
  d.spec->>'instructions' AS instructions, d.spec->>'model_class' AS model_class,
  d.spec->'model'->>'provider' AS model_provider, d.spec->'model'->>'id' AS model_id,
  d.spec->>'name' AS name, d.spec->>'description' AS description,
  d.spec->>'effort' AS effort,
  CASE WHEN jsonb_typeof(d.spec->'tools') = 'array' THEN d.spec->'tools' ELSE '[]'::jsonb END AS tools,
  CASE WHEN jsonb_typeof(d.spec->'collaboration'->'can_delegate_to') = 'array'
    THEN ARRAY(SELECT jsonb_array_elements_text(d.spec->'collaboration'->'can_delegate_to'))
    ELSE ARRAY[]::text[] END AS can_delegate_to,
  COALESCE((d.spec->'setup'->>'sub_agents')::boolean = false, false) AS spawn_disabled
  FROM registry.agent a
  LEFT JOIN registry.agent_definition d
    ON d.agent_id = a.id AND d.version = a.active_definition_version`;

/** GetAgent variant: $3 pins the definition version (0 keeps the active one). */
export const SELECT_AGENT_PINNED = SELECT_AGENT.replace(
  'd.version = a.active_definition_version',
  'd.version = COALESCE(NULLIF($3::int, 0), a.active_definition_version)',
);

/**
 * Map a runtime agent row to the Agents wire message.
 * @param row - runtime agent row.
 * @returns the Agent message init.
 */
export function toRuntimeAgent(row: RuntimeAgentRow) {
  return {
    id: row.id,
    handle: row.handle ?? '',
    status: row.status ?? '',
    definitionVersion: row.definition_version === null ? '' : String(row.definition_version),
    instructions: row.instructions ?? '',
    modelClass: row.model_class ?? '',
    modelProvider: row.model_provider ?? '',
    modelId: row.model_id ?? '',
    name: row.name ?? '',
    description: row.description ?? '',
    tools: toToolRefs(row.tools),
    canDelegateTo: row.can_delegate_to ?? [],
    spawnDisabled: row.spawn_disabled ?? false,
    effort: row.effort ?? '',
  };
}
