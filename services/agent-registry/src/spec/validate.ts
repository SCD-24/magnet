import { Code, ConnectError } from '@connectrpc/connect';
import { Ajv2020 } from 'ajv/dist/2020.js';
import schema from './agent-definition.schema.json' with { type: 'json' };

/** A tool binding in an agent definition. */
export interface AgentToolSpec {
  tool_id: string;
  version: number;
  actions: string[];
}

/** An agent definition spec (JSON object validated against the schema). */
export interface AgentSpec {
  name: string;
  description?: string;
  instructions: string;
  model: { provider: string; id: string };
  tools: AgentToolSpec[];
  triggers?: { crons?: string[]; event_filters?: object[] };
  memory?: object;
}

const ajv = new Ajv2020({ allErrors: true });
const validator = ajv.compile<AgentSpec>(schema);

function duplicateToolIds(spec: AgentSpec): string[] {
  const seen = new Set<string>();
  return spec.tools.filter((t) => seen.size === seen.add(t.tool_id).size).map((t) => t.tool_id);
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
    prev.model.provider !== next.model.provider || prev.model.id !== next.model.id;
  return modelChanged || toolActions(prev) !== toolActions(next);
}
