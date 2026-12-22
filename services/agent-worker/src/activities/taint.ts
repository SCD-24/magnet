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
const PIN_TAINT = 'web';
const MCP_TOOL_PREFIX = 'mcp_';
const READ_RISK = 'read';
const MAX_ORIGIN_HOST_CHARS = 253;
const BARE_HOST = /^[a-z0-9.-]+$/i;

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

export function destinationOf(
  tool: AgentTool,
  input: { [key: string]: unknown },
): string | undefined {
  if (tool.destinationArg === undefined) return tool.destination;
  const v = input[tool.destinationArg];
  return typeof v === 'string' ? normaliseUrl(v) : undefined;
}

function normaliseUrl(v: string): string {
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : v;
  } catch {
    return v;
  }
}

export function normaliseInput<T extends { [key: string]: unknown }>(tool: AgentTool, input: T): T {
  if (tool.destinationArg === undefined) return input;
  const v = input[tool.destinationArg];
  if (typeof v !== 'string') return input;
  const n = normaliseUrl(v);
  return n === v ? input : { ...input, [tool.destinationArg]: n };
}

export function mergedTaint(
  messages: readonly { blocks: readonly ModelBlock[] }[],
  tools: readonly AgentTool[],
  inherited: readonly string[] | undefined,
): string[] {
  return [...new Set([...taintOf(messages, tools), ...(inherited ?? [])])];
}

export interface Provenance {
  taint: string[];
  origin: OriginEntry[];
  taintComplete: boolean;
}

export function originJson(origin: readonly OriginEntry[] | undefined): string | undefined {
  return origin === undefined ? undefined : JSON.stringify(origin);
}

function resultOrigins(messages: readonly { blocks: readonly ModelBlock[] }[]): OriginEntry[][] {
  return messages.flatMap((m) =>
    m.blocks.flatMap((b) => (b.type === 'tool_result' && b.origin !== undefined ? [b.origin] : [])),
  );
}

function inputsComplete(input: Pick<RunAgentStepInput, 'taintComplete' | 'context'>): boolean {
  return input.taintComplete === true && input.context.turns.every((t) => t.taintComplete === true);
}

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

export function storedTaint(
  messages: readonly { blocks: readonly ModelBlock[] }[],
  ctx: { tools: readonly AgentTool[] },
  input: Pick<RunAgentStepInput, 'taint' | 'context'>,
): string[] {
  const { turns, pinned } = input.context;
  const pinTaint = (pinned ?? []).some((p) => p.tainted) ? [PIN_TAINT] : [];
  const turnTaint = turns.flatMap((t) => t.taint ?? []);
  return [
    ...new Set([...mergedTaint(messages, ctx.tools, input.taint), ...turnTaint, ...pinTaint]),
  ];
}

export function setStoredLabels(
  messages: readonly { blocks: readonly ModelBlock[] }[],
  ctx: { tools: readonly AgentTool[]; storedTaint?: string[]; storedLabelsMissing?: boolean },
  input: Pick<RunAgentStepInput, 'taint' | 'context'>,
): void {
  ctx.storedTaint = storedTaint(messages, ctx, input);
  ctx.storedLabelsMissing = input.context.turns.some((t) => t.taint === undefined);
}

export function decisionTaint(
  stored: readonly string[] | undefined,
  roundTaint: readonly string[] | undefined,
  labelsMissing: boolean,
): string[] {
  const unknown = stored === undefined || labelsMissing ? [PIN_TAINT] : [];
  return [...new Set([...unknown, ...(stored ?? []), ...(roundTaint ?? [])])];
}

function hostOf(destination: string): string | undefined {
  let host = '';
  try {
    host = new URL(destination).hostname;
  } catch {}
  if (host === '' && BARE_HOST.test(destination)) host = destination;
  return host === '' ? undefined : host.toLowerCase().slice(0, MAX_ORIGIN_HOST_CHARS);
}

function originOf(tool: AgentTool, input: unknown): OriginEntry[] {
  const destination = destinationOf(tool, input as { [key: string]: unknown }) ?? '';
  const host = hostOf(destination);
  if (host === undefined) return [];
  return [{ host, firstSeen: new Date().toISOString(), via: tool.modelName }];
}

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
