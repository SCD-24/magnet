import type { AgentTool, ModelBlock } from '@magnet/runtime-contracts';

const WEB_TOOL_IDS = new Set(['web_fetch', 'web_search']);

/**
 * Taint labels for a round: ["web"] once an earlier tool_result answers a web_fetch/web_search
 * tool_use, plus the labels a successful tool_result carries itself (fresh VM output), else []. An isError result (a Guard BLOCK, an approval timeout) carries fixed text
 * and no fetched content, so it does not count; a successful result with an {error} body does.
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
      if (b.type !== 'tool_result' || b.isError === true) continue;
      if (web.has(b.toolUseId)) labels.add('web');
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
