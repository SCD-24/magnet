import type { AgentTool } from '@magnet/runtime-contracts';
import { agentMessageTool } from './agent-message.js';
import type { RuntimeActivityDeps } from './activities.js';
import { offeredRefs } from './context-rooms.js';
import { COMPUTER_TOOL_PREFIX, withoutDisabledComputer } from './computer-gate.js';
import { contextFlags } from './context-flags.js';
import { delegationOffer } from './delegation-context.js';
import { withoutUnenabledRoot } from './root-gate.js';
import { applyCeiling, spawnTool } from './sub-agent-context.js';
import type { SubAgentTurn } from './sub-agent-context.js';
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
      ...(t.devRole === undefined || t.devRole === '' ? {} : { devRole: t.devRole }),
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

/** Tool id of the first-party plan tool. */
const PLAN_TOOL_ID = 'plan';

/** The plan action only a reviewer sub-agent may call. */
const RECORD_REVIEW_ACTION = 'record_review';

/**
 * The refs without the plan tool's record_review unless the turn is a reviewer's; a plan ref left
 * with no action is dropped. The Guard refuses that call from anyone else, so it is not offered.
 */
function withoutForeignReview(refs: ToolRef[], reviewer: boolean): ToolRef[] {
  if (reviewer) return refs;
  return refs.flatMap((r) => {
    if (r.toolId !== PLAN_TOOL_ID) return [r];
    const actions = r.actions.filter((a) => a !== RECORD_REVIEW_ACTION);
    return actions.length > 0 ? [{ ...r, actions }] : [];
  });
}

/** Tool id of the first-party memory tool. */
const MEMORY_TOOL_ID = 'memory';

/**
 * The refs without the memory tool unless memory-engine answered that retrieval is enabled; an
 * engine that does not say, or has it off, has no memory for the tool to search.
 */
function withoutDisabledMemory(refs: ToolRef[], retrieval: boolean): ToolRef[] {
  if (retrieval) return refs;
  return refs.filter((r) => r.toolId !== MEMORY_TOOL_ID);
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
 * What a turn may offer (see turnSetup); `retrieval` unset counts as off, and so does
 * `workspaces` (whether working folders can be made for a spawned sub-agent).
 */
type TurnGates = {
  messaging: boolean;
  solo: boolean;
  delegateTo: string[];
  spawn: boolean;
  retrieval?: boolean;
  workspaces?: boolean;
};

/**
 * The tools, delegation offer and flags a turn is built from; `messaging` is off in rooms,
 * `solo` (not a room) gates the rooms tool, `delegateTo` lists the agents delegate_task may
 * name (see delegationTargets), and `spawn` is off in rooms and for a task delegated out of one.
 * A reviewer sub-agent is never offered spawn_subagent, and only a reviewer is offered the plan
 * tool's record_review. The memory tool is offered only when `retrieval` is set.
 */
export async function turnSetup(
  deps: RuntimeActivityDeps,
  req: { userId: string; agentId: string; threadId: string },
  agent: TurnAgent,
  gates: TurnGates,
  sub?: SubAgentTurn,
) {
  const offered = offeredRefs(agent.tools ?? [], gates.solo);
  const remembered = withoutDisabledMemory(offered, gates.retrieval === true);
  const bounded = sub === undefined ? remembered : applyCeiling(remembered, sub.ceiling);
  const refs = withoutForeignReview(bounded, sub?.reviewer === true);
  // A sub-agent never delegates or messages; spawn is withheld at the depth limit.
  const turnMessaging = sub === undefined && gates.messaging;
  const found = await contextTools(deps, req, refs, turnMessaging);
  const delegateTo = sub === undefined ? gates.delegateTo : [];
  const base = await delegationOffer(deps.agents, delegateTo, { userId: req.userId, found });
  const limits = deps.subAgentLimits;
  const spawn =
    gates.spawn &&
    sub?.reviewer !== true &&
    limits !== undefined &&
    (sub?.depth ?? 0) < limits.maxDepth;
  const spawned = spawn ? [...base.tools, spawnTool(gates.workspaces === true)] : undefined;
  const offer = spawned === undefined ? base : { ...base, tools: spawned };
  return { found, offer, flags: turnFlags(deps, turnMessaging, found, offer.handles) };
}
