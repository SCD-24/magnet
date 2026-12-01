import { AGENT_TOOL_ACTIONS_MAX, countAgentToolActions } from '@magnet/api-contract';
import { Code, ConnectError } from '@connectrpc/connect';
import { Ajv2020 } from 'ajv/dist/2020.js';
import schema from './agent-definition.schema.json' with { type: 'json' };
import { parseCronSchedule } from './cron.js';

/** A tool binding in an agent definition. */
export interface AgentToolSpec {
  tool_id: string;
  version: number;
  actions: string[];
}

/** A cron trigger: a bare schedule string or a schedule with an optional goal. */
export type CronTrigger = string | { schedule: string; goal?: string };

/** An event filter trigger. */
export interface EventFilter {
  type: string;
  source?: string;
  match?: Record<string, string | number | boolean>;
  goal?: string;
}

/** The setup an agent was set up with: its key, whether it may spawn sub-agents, added actions. */
export interface AgentSetupSpec {
  key: string;
  sub_agents: boolean;
  added: { tool_id: string; actions: string[] }[];
}

/** An agent definition spec (JSON object validated against the schema). */
export interface AgentSpec {
  name: string;
  description?: string;
  instructions: string;
  model?: { provider: string; id: string };
  effort?: 'low' | 'medium' | 'high';
  tools: AgentToolSpec[];
  triggers?: { crons?: CronTrigger[]; event_filters?: EventFilter[] };
  memory?: object;
  collaboration?: { can_delegate_to?: string[] };
  setup?: AgentSetupSpec;
}

const ajv = new Ajv2020({ allErrors: true });
const validator = ajv.compile<AgentSpec>(schema);

function duplicateToolIds(spec: AgentSpec): string[] {
  const seen = new Set<string>();
  return spec.tools.filter((t) => seen.size === seen.add(t.tool_id).size).map((t) => t.tool_id);
}

/** Throw InvalidArgument naming /triggers/crons/<i> for the first bad cron schedule. */
function checkCrons(spec: AgentSpec): void {
  (spec.triggers?.crons ?? []).forEach((c, i) => {
    try {
      parseCronSchedule(typeof c === 'string' ? c : c.schedule);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      throw new ConnectError(
        `invalid agent spec: /triggers/crons/${i} ${why}`,
        Code.InvalidArgument,
      );
    }
  });
}

/**
 * Validate a spec against the agent-definition JSON Schema (plus unique tool_id).
 * @param spec - parsed JSON value.
 * @returns the spec typed as AgentSpec.
 * @throws ConnectError InvalidArgument listing every violation by instancePath.
 */
export function validateSpec(spec: unknown): AgentSpec {
  if (!validator(spec)) {
    const msg = (validator.errors ?? []).map((e) => `${e.instancePath} ${e.message}`).join('; ');
    throw new ConnectError(`invalid agent spec: ${msg}`, Code.InvalidArgument);
  }
  const dups = duplicateToolIds(spec);
  if (dups.length > 0) {
    throw new ConnectError(
      `invalid agent spec: /tools duplicate tool_id ${dups.join(', ')}`,
      Code.InvalidArgument,
    );
  }
  checkCrons(spec);
  return spec;
}

/**
 * Parse spec bytes as JSON and validate them.
 * @param bytes - UTF-8 JSON bytes.
 * @returns the validated spec.
 * @throws ConnectError InvalidArgument for malformed JSON or schema violations.
 */
export function parseSpec(bytes: Uint8Array): AgentSpec {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new ConnectError('spec_json is not valid JSON', Code.InvalidArgument);
  }
  return validateSpec(parsed);
}

/**
 * Refuse a change that leaves an allowlist over the actions one agent can hold and, when there are
 * previous tools, raises their total; an over-limit agent may keep or lower its total.
 * Deliberately not part of validateSpec/parseSpec, activate, rollback, deploy or the writers that
 * copy the current tools unchanged: stored specs stay usable, and rollback is the escape hatch for
 * a bad deploy.
 * @param next - the whole resulting allowlist.
 * @param prev - the agent's current allowlist; omitted when there is none.
 * @throws ConnectError InvalidArgument naming the limit and the resulting total.
 */
export function checkActionTotal(next: AgentToolSpec[], prev?: AgentToolSpec[]): void {
  const total = countAgentToolActions(next);
  if (total <= AGENT_TOOL_ACTIONS_MAX) return;
  if (prev !== undefined && total <= countAgentToolActions(prev)) return;
  const limit = `an agent can hold at most ${AGENT_TOOL_ACTIONS_MAX} tool actions`;
  throw new ConnectError(`${limit}; this change would give it ${total}`, Code.InvalidArgument);
}

/** The sorted `tool_id@version:action` set of a spec. */
function toolActions(spec: AgentSpec): string {
  const refs = spec.tools.flatMap((t) => t.actions.map((a) => `${t.tool_id}@${t.version}:${a}`));
  return JSON.stringify([...new Set(refs)].sort());
}

/**
 * Whether moving from `prev` to `next` is a risky change: the model differs or the
 * set of `tool_id@version:action` differs. A first version (no prev) and edits to
 * instructions, description or name only are not risky.
 * @param prev - previous (active) version's spec, or undefined for a first version.
 * @param next - new spec.
 * @returns true when eval gating applies.
 */
export function isRisky(prev: AgentSpec | undefined, next: AgentSpec): boolean {
  if (prev === undefined) return false;
  const modelChanged =
    prev.model?.provider !== next.model?.provider || prev.model?.id !== next.model?.id;
  return modelChanged || toolActions(prev) !== toolActions(next);
}
