import type { AgentTool } from '@magnet/runtime-contracts';
import { agentMessageTool } from './agent-message.js';
import type { RuntimeActivityDeps } from './activities.js';
import { offeredRefs } from './context-rooms.js';
import { COMPUTER_TOOL_PREFIX, withoutDisabledComputer } from './computer-gate.js';
import { contextFlags } from './context-flags.js';
import { delegationOffer } from './delegation-context.js';
import { withoutUnenabledRoot } from './root-gate.js';
import { withoutDisabledWebSearch } from './web-search-gate.js';
import { describeOrSkip } from './tool-describe.js';
import type { DescribedTool, ToolRef } from './tool-describe.js';

/** The agent fields a turn's tools are read from. */
type TurnAgent = { tools?: ToolRef[] };

function toAgentTool(t: DescribedTool): AgentTool | undefined {
  try {
    const inputSchema: unknown = JSON.parse(t.inputSchemaJson);
    return {
      modelName: t.modelName,
      toolRef: t.toolRef,
      toolId: t.toolId,
      version: t.version,
      action: t.action,
      description: t.description,
      inputSchema,
      destination: t.destination,
      credentialHandle: t.credentialHandle,
      ...(t.destinationArg === undefined || t.destinationArg === ''
        ? {}
        : { destinationArg: t.destinationArg }),
      ...(t.risk === undefined || t.risk === '' ? {} : { risk: t.risk }),
    };
  } catch {
    return undefined;
  }
}

async function resolveTools(
  deps: RuntimeActivityDeps,
  userId: string,
  refs: ToolRef[],
): Promise<AgentTool[]> {
  if (refs.length === 0) return [];
  if (deps.tools === undefined) {
    console.warn(
      `buildContext: tool catalog not configured; skipped ${String(refs.length)} tool(s)`,
    );
    return [];
  }
  const tools = await describeOrSkip(deps.tools, userId, refs, deps.logger);
  if (tools === undefined) return [];
  const mapped = tools.map(toAgentTool).filter((t): t is AgentTool => t !== undefined);
  const dropped = tools.length - mapped.length;
  if (dropped > 0) {
    console.warn(`buildContext: dropped ${String(dropped)} tool(s) with invalid schema`);
  }
  return mapped;
}

/** Why web_search was dropped for a user who should have it. */
type WebSearchFlags = { needsKey: boolean; unavailable: boolean };

/**
 * The model tools of a turn: catalog tools (computer ones only when configured) and messaging;
 * `webSearchNeedsKey` is set when web_search was dropped only for want of the user's key.
 */
async function contextTools(
  deps: RuntimeActivityDeps,
  req: { userId: string; agentId: string },
  refs: ToolRef[],
  messaging: boolean,
): Promise<{ tools: AgentTool[]; webSearch: WebSearchFlags }> {
  const computerTools = withoutDisabledComputer(
    deps,
    await resolveTools(deps, req.userId, refs),
    req.agentId,
  );
  const catalog = await withoutUnenabledRoot(deps, computerTools, req);
  const search = await withoutDisabledWebSearch(deps, catalog, req);
  return {
    tools: [...search.tools, ...(messaging ? [agentMessageTool()] : [])],
    webSearch: { needsKey: search.needsKey, unavailable: search.unavailable },
  };
}

/** The run-context flags of a turn; a computer tool that survived filtering adds VM guidance. */
function turnFlags(
  deps: RuntimeActivityDeps,
  messaging: boolean,
  found: { tools: AgentTool[]; webSearch: WebSearchFlags },
  handles?: string[],
): ReturnType<typeof contextFlags> {
  const computer = found.tools.some((t) => t.toolRef.startsWith(COMPUTER_TOOL_PREFIX));
  return contextFlags(
    deps.computerConfigured === true,
    messaging,
    found.webSearch,
    computer,
    handles,
  );
}

/**
 * The tools, delegation offer and flags a turn is built from; `messaging` is off in rooms,
 * `solo` (not a room) gates the rooms tool, and `delegateTo` lists the agents delegate_task may
 * name (see delegationTargets).
 */
export async function turnSetup(
  deps: RuntimeActivityDeps,
  req: { userId: string; agentId: string; threadId: string },
  agent: TurnAgent,
  gates: { messaging: boolean; solo: boolean; delegateTo: string[] },
) {
  const { messaging, solo } = gates;
  const found = await contextTools(deps, req, offeredRefs(agent.tools ?? [], solo), messaging);
  const offer = await delegationOffer(deps.agents, gates.delegateTo, { userId: req.userId, found });
  return { found, offer, flags: turnFlags(deps, messaging, found, offer.handles) };
}
