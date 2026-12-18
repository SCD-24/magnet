import { SECRETS_SEND_TOOL_REF } from '@magnet/api-contract';
import { mergeOrigins, originField } from '@magnet/runtime-contracts';
import type {
  AgentTool,
  ModelBlock,
  OriginEntry,
  RunAgentStepInput,
  ToolResultModelBlock,
} from '@magnet/runtime-contracts';
import type { GateScope } from '../guard/gate-mode.js';
import { VM_OUTPUT_TAINT } from './untrusted-output.js';

const WEB_TOOL_IDS = new Set(['web_fetch', 'web_search']);
/** The taint of an untrusted pin: outside content, as a fetched page is. */
const PIN_TAINT = 'web';
/** Tool id prefix of an MCP tool: its server is a remote, untrusted party. */
const MCP_TOOL_PREFIX = 'mcp_';
/** The catalog risk class of an action that only reads. */
const READ_RISK = 'read';
/** Longest host kept in an origin entry: the DNS name limit. */
const MAX_ORIGIN_HOST_CHARS = 253;
const BARE_HOST = /^[a-z0-9.-]+$/i;

/**
 * Taint labels for a round: ["web"] once an earlier successful tool_result answers a
 * web_fetch/web_search tool_use, plus the labels any tool_result carries itself (fresh VM output),
 * else []. An isError result answering a web tool (a Guard BLOCK, an approval timeout) carries fixed
 * text and no fetched content, so the web tool alone does not taint it; a successful result with an
 * {error} body does. An isError result's own labels count all the same: a timed-out exec carries VM
 * output.
 * Derived from the conversation alone, so retries and approval resumes keep it.
 * @param messages - the conversation so far.
 * @param tools - tools offered to the step (maps model names to tool ids).
 * @returns the taint labels.
 */
export function taintOf(
  messages: readonly { blocks: readonly ModelBlock[] }[],
  tools: readonly AgentTool[],
): string[] {
  const web = new Set<string>();
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.type !== 'tool_use') continue;
      const tool = tools.find((t) => t.modelName === b.name);
      if (tool !== undefined && WEB_TOOL_IDS.has(tool.toolId)) web.add(b.id);
    }
  }
  const labels = new Set<string>();
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.type !== 'tool_result') continue;
      if (b.isError !== true && web.has(b.toolUseId)) labels.add('web');
      for (const t of b.taint ?? []) labels.add(t);
    }
  }
  return [...labels];
}

/**
 * The proposal destination: the model's argument named by destinationArg, else the tool's own.
 * @param tool - the tool being proposed.
 * @param input - the model's tool input object.
 * @returns the destination, or undefined when destinationArg names no string argument.
 */
export function destinationOf(
  tool: AgentTool,
  input: { [key: string]: unknown },
): string | undefined {
  if (tool.destinationArg === undefined) return tool.destination;
  const v = input[tool.destinationArg];
  return typeof v === 'string' ? normaliseUrl(v) : undefined;
}

/** The WHATWG-normalised form of an http(s) URL string; anything else is returned untouched. */
function normaliseUrl(v: string): string {
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : v;
  } catch {
    return v;
  }
}

/**
 * The tool input with the destinationArg value normalised, so the proposal arguments, the
 * destination and the executed input carry one string.
 * @param tool - the tool being proposed.
 * @param input - the model's tool input object.
 * @returns the input, copied with the normalised value when it changed.
 */
export function normaliseInput<T extends { [key: string]: unknown }>(tool: AgentTool, input: T): T {
  if (tool.destinationArg === undefined) return input;
  const v = input[tool.destinationArg];
  if (typeof v !== 'string') return input;
  const n = normaliseUrl(v);
  return n === v ? input : { ...input, [tool.destinationArg]: n };
}

/**
 * The taint of a round: the labels the conversation derives ({@link taintOf}) united with the
 * labels the task inherited from the agent turn that woke it. Inherited taint is never cleared.
 * @param messages - the conversation so far.
 * @param tools - tools offered to the step.
 * @param inherited - labels carried on the task input; absent on old payloads.
 * @returns the distinct labels, `web` first.
 */
export function mergedTaint(
  messages: readonly { blocks: readonly ModelBlock[] }[],
  tools: readonly AgentTool[],
  inherited: readonly string[] | undefined,
): string[] {
  return [...new Set([...taintOf(messages, tools), ...(inherited ?? [])])];
}

/** The labels and the origin of a round. Only the labels ever reach the Guard. */
export interface Provenance {
  taint: string[];
  origin: OriginEntry[];
  /**
   * Whether `taint` holds every source: true only when EVERY input was complete. That is the gate
   * in enforce at this round and at every earlier label decision of the step (an unreadable mode
   * counts as enforce), every read turn stored with `taint_complete`, a waking turn whose labels are
   * known complete (`input.taintComplete`), and a step that resumed from a state that was complete.
   * Under `off` and `shadow` the labels of read turns, pins, connector reads and VM output are left
   * out, so a row stored with `false` must be treated as possibly tainted by a reader that needs
   * the full picture. Stored as `taint_complete`.
   */
  taintComplete: boolean;
}

/**
 * The origin of a round as the Guard's display-only `origin_json`: the JSON list, `[]` for a round
 * with no origin, and absent (so unknown) when the round has none computed.
 * @param origin - the round's origin, if computed.
 * @returns JSON text, or undefined.
 */
export function originJson(origin: readonly OriginEntry[] | undefined): string | undefined {
  return origin === undefined ? undefined : JSON.stringify(origin);
}

/**
 * The origin lists of the tool results of a conversation, error results included: like the labels
 * in {@link taintOf}, an error result's own origin counts (a failed MCP call and a relayed delegate
 * reply carry one).
 */
function resultOrigins(messages: readonly { blocks: readonly ModelBlock[] }[]): OriginEntry[][] {
  return messages.flatMap((m) =>
    m.blocks.flatMap((b) => (b.type === 'tool_result' && b.origin !== undefined ? [b.origin] : [])),
  );
}

/**
 * Whether the stored inputs of a round are known complete: the waking turn's labels and every read
 * turn's. A missing flag counts as not complete (legacy row, old engine or payload).
 */
function inputsComplete(input: Pick<RunAgentStepInput, 'taintComplete' | 'context'>): boolean {
  return input.taintComplete === true && input.context.turns.every((t) => t.taintComplete === true);
}

/**
 * The provenance of a round: {@link mergedTaint}, plus the taint of the turns the task read when the
 * Guard's gate is in enforce only, so a reload cannot launder a message, and under the same check
 * `web` when an untrusted pin of the agent is loaded in the prompt; and the origin of the task
 * input, the read turns and the results, in every mode (origin is display data and adds no hand-off
 * card). The mode is asked for on every call, because it also decides `taintComplete`: true only
 * when every input is complete (see {@link Provenance}), the gate in enforce being one of them.
 * @param messages - the conversation so far.
 * @param ctx - tools offered to the step, and the gate mode.
 * @param input - the step's inherited taint and origin and its context turns.
 * @returns the distinct labels, `web` first, the merged origin and whether the labels are complete.
 */
export async function roundProvenance(
  messages: readonly { blocks: readonly ModelBlock[] }[],
  ctx: GateScope & { tools: readonly AgentTool[]; labels?: { incomplete: boolean } },
  input: Pick<RunAgentStepInput, 'taint' | 'taintComplete' | 'origin' | 'context'>,
): Promise<Provenance> {
  const { turns, pinned } = input.context;
  const turnTaint = turns.flatMap((t) => t.taint ?? []);
  const pinTaint = (pinned ?? []).some((p) => p.tainted) ? [PIN_TAINT] : [];
  const readTaint = [...turnTaint, ...pinTaint];
  const enforced = await ctx.gateEnforced();
  const read = readTaint.length > 0 && enforced ? readTaint : [];
  return {
    taint: [...new Set([...mergedTaint(messages, ctx.tools, input.taint), ...read])],
    origin: mergeOrigins(input.origin, ...turns.map((t) => t.origin), ...resultOrigins(messages)),
    taintComplete: enforced && ctx.labels?.incomplete !== true && inputsComplete(input),
  };
}

/** The host of a destination: a URL's, or the value itself when it reads as a bare host name. */
function hostOf(destination: string): string | undefined {
  let host = '';
  try {
    host = new URL(destination).hostname;
  } catch {
    // Not a URL: only a bare host name is left to accept.
  }
  if (host === '' && BARE_HOST.test(destination)) host = destination;
  return host === '' ? undefined : host.toLowerCase().slice(0, MAX_ORIGIN_HOST_CHARS);
}

/** The origin of a result, from the tool_use input; none when no host can be told. */
function originOf(tool: AgentTool, input: unknown): OriginEntry[] {
  const destination = destinationOf(tool, input as { [key: string]: unknown }) ?? '';
  const host = hostOf(destination);
  if (host === undefined) return [];
  return [{ host, firstSeen: new Date().toISOString(), via: tool.modelName }];
}

/**
 * Mark the settled result of a connector call. A web tool, a read, an MCP tool or `secrets` send
 * gets its origin in every mode; a read also gets the `web` taint, when the Guard's gate is in
 * enforce only, and an MCP tool or `secrets` send (a remote host's reply, though its risk class is a
 * write) gets it in every mode, whatever its risk class. An error result is marked the same way: its
 * text can come from the remote party. Everything else is returned as is.
 * @param gate - the gate mode.
 * @param tool - the tool that ran.
 * @param input - the tool_use input (supplied by the model through the worker: display only).
 * @param settled - the settled outcome of the call.
 * @returns the settled outcome, marked when it is a read, web or MCP result.
 */
export async function markConnectorResult<
  S extends { result: ToolResultModelBlock } | { pending: unknown },
>(gate: GateScope, tool: AgentTool, input: unknown, settled: S): Promise<S> {
  if (!('result' in settled)) return settled;
  const read = tool.risk === READ_RISK;
  const remote = tool.toolId.startsWith(MCP_TOOL_PREFIX) || tool.toolRef === SECRETS_SEND_TOOL_REF;
  if (!read && !remote && !WEB_TOOL_IDS.has(tool.toolId)) return settled;
  const tainted = remote || (read && (await gate.gateEnforced()));
  const taint = tainted ? { taint: [VM_OUTPUT_TAINT] } : {};
  const result = { ...settled.result, ...originField(originOf(tool, input)), ...taint };
  return { ...settled, result };
}
