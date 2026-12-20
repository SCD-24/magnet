import { AGENT_TOOL_ACTIONS_MAX, countAgentToolActions } from '@magnet/api-contract';
import { Code, ConnectError } from '@connectrpc/connect';
import { Ajv2020 } from 'ajv/dist/2020.js';
import schema from './agent-definition.schema.json' with { type: 'json' };
import { parseCronSchedule } from './cron.js';

export interface AgentToolSpec {
  tool_id: string;
  version: number;
  actions: string[];
}

export type CronTrigger = string | { schedule: string; goal?: string };

export interface EventFilter {
  type: string;
  source?: string;
  match?: Record<string, string | number | boolean>;
  goal?: string;
}

export interface AgentSetupSpec {
  key: string;
  sub_agents: boolean;
  added: { tool_id: string; actions: string[] }[];
}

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

export function parseSpec(bytes: Uint8Array): AgentSpec {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new ConnectError('spec_json is not valid JSON', Code.InvalidArgument);
  }
  return validateSpec(parsed);
}

export function checkActionTotal(next: AgentToolSpec[], prev?: AgentToolSpec[]): void {
  const total = countAgentToolActions(next);
  if (total <= AGENT_TOOL_ACTIONS_MAX) return;
  if (prev !== undefined && total <= countAgentToolActions(prev)) return;
  const limit = `an agent can hold at most ${AGENT_TOOL_ACTIONS_MAX} tool actions`;
  throw new ConnectError(`${limit}; this change would give it ${total}`, Code.InvalidArgument);
}

function toolActions(spec: AgentSpec): string {
  const refs = spec.tools.flatMap((t) => t.actions.map((a) => `${t.tool_id}@${t.version}:${a}`));
  return JSON.stringify([...new Set(refs)].sort());
}

export function isRisky(prev: AgentSpec | undefined, next: AgentSpec): boolean {
  if (prev === undefined) return false;
  const modelChanged =
    prev.model?.provider !== next.model?.provider || prev.model?.id !== next.model?.id;
  return modelChanged || toolActions(prev) !== toolActions(next);
}
