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

const PLAN_TOOL_ID = 'plan';

const RECORD_REVIEW_ACTION = 'record_review';

function withoutForeignReview(refs: ToolRef[], reviewer: boolean): ToolRef[] {
  if (reviewer) return refs;
  return refs.flatMap((r) => {
    if (r.toolId !== PLAN_TOOL_ID) return [r];
    const actions = r.actions.filter((a) => a !== RECORD_REVIEW_ACTION);
    return actions.length > 0 ? [{ ...r, actions }] : [];
  });
}

const MEMORY_TOOL_ID = 'memory';

function withoutDisabledMemory(refs: ToolRef[], retrieval: boolean): ToolRef[] {
  if (retrieval) return refs;
  return refs.filter((r) => r.toolId !== MEMORY_TOOL_ID);
}

type WebSearchFlags = { needsKey: boolean; unavailable: boolean };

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

type TurnGates = {
  messaging: boolean;
  solo: boolean;
  delegateTo: string[];
  spawn: boolean;
  retrieval?: boolean;
  workspaces?: boolean;
};

function canOfferSpawn(deps: RuntimeActivityDeps, gates: TurnGates, sub?: SubAgentTurn): boolean {
  const limits = deps.subAgentLimits;
  return (
    gates.spawn &&
    sub?.reviewer !== true &&
    limits !== undefined &&
    (sub?.depth ?? 0) < limits.maxDepth
  );
}

export async function turnSetup(
  deps: RuntimeActivityDeps,
  req: { userId: string; agentId: string; threadId: string },
  agent: TurnAgent,
  gates: TurnGates,
  sub?: SubAgentTurn,
  page?: readonly { id: string; handle: string }[],
) {
  const offered = offeredRefs(agent.tools ?? [], gates.solo);
  const remembered = withoutDisabledMemory(offered, gates.retrieval === true);
  const bounded = sub === undefined ? remembered : applyCeiling(remembered, sub.ceiling);
  const refs = withoutForeignReview(bounded, sub?.reviewer === true);
  const turnMessaging = sub === undefined && gates.messaging;
  const found = await contextTools(deps, req, refs, turnMessaging);
  const delegateTo = sub === undefined ? gates.delegateTo : [];
  const base = await delegationOffer(deps.agents, delegateTo, { userId: req.userId, found, page });
  const spawned = canOfferSpawn(deps, gates, sub)
    ? [...base.tools, spawnTool(gates.workspaces === true)]
    : undefined;
  const offer = spawned === undefined ? base : { ...base, tools: spawned };
  return { found, offer, flags: turnFlags(deps, turnMessaging, found, offer.handles) };
}
