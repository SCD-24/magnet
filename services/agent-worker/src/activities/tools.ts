import { Outcome, type ActionOutcome } from '@magnet/guard-proto';
import { AGENT_MESSAGE_TOOL_NAME } from '@magnet/runtime-contracts';
import type {
  AgentMessageCall,
  AgentTool,
  DelegateCall,
  ModelBlock,
  ModelMessage,
  OriginEntry,
  PendingToolUse,
  SpawnCall,
} from '@magnet/runtime-contracts';
import { ConnectError } from '@connectrpc/connect';
import { isComputerTool, isFilesTool } from '../computer/client.js';
import type { ComputerClient, ExecuteResult } from '../computer/client.js';
import { isRoutinesTool, unattendedRefusal } from '../routines/executor.js';
import type { RoutinesScope } from '../routines/executor.js';
import { isWorkerExecutedTool, type WorkerScope } from './worker-tools.js';
import { controlWaitResult, errorResult, recordedWorkerCall, settle } from './worker-outcome.js';
import type { Settled } from './worker-outcome.js';
import { recordToolEnded, resumeAtSafePoint, startOrStop } from './tool-outcome.js';
import { endedResult, ENDINGS, settleDecided, type StartedCall } from './tool-ended.js';
import { beforeCallResult, type BeforeCallScope } from '../brain/before-call.js';
import type { BrainClient } from '../brain/client.js';
import { withAfterError } from '../brain/lookup.js';
import type { GuardClient } from '../guard/client.js';
import type { GateScope } from '../guard/gate-mode.js';
import { GUARD_UNAVAILABLE, withGuardOrUnavailable } from './guard-availability.js';
import { computerRequestId, connectorRequestId } from './request-id.js';
import { destinationOf, markConnectorResult, normaliseInput, originJson } from './taint.js';
import { inputError } from './arguments.js';
import { collectBuiltinCall, isJsonObject } from './builtin-calls.js';
import {
  isControlHeld,
  isDecisionExpired,
  isResultTooLarge,
  rejectedArguments,
  REFUSAL_CODES,
  REJECTED_ARGUMENTS_TEXT,
  refusalText,
} from './runtime-refusal.js';
import { computerResult, taintFiles, viewResult } from './untrusted-output.js';
import { executeInput, settleRuntime, VIEW_ACTION, VIEW_REPLAYED_TEXT } from './computer-allow.js';
import { pdfToolResult } from './pdf-text.js';
import type { ComputerAllow } from './computer-allow.js';
import type { CancelSource } from './cancellation.js';

export {
  MAX_COMPUTER_TEXT_CHARS,
  MAX_SCREENSHOT_BASE64_CHARS,
  MAX_TOOL_RESULT_CHARS,
} from './untrusted-output.js';

const RESULT_TOO_LARGE_TEXT = 'result_too_large: output too large; narrow the command';
/** Tool result when the Guard replays an ALLOW of a dispatched tool: its result is not returned. */
const ALREADY_EXECUTED_TEXT =
  'already_executed: this action ran in an earlier attempt; its result is unavailable';
/** Tool result when the agent has no Guard client (no Guard connection or no SVID). */
export const TOOL_UNAVAILABLE_TEXT = 'tool unavailable in this environment';

/** A tool_use block. */
export type ToolUseBlock = Extract<ModelBlock, { type: 'tool_use' }>;
/** A tool_result block. */
export type ToolResultBlock = Extract<ModelBlock, { type: 'tool_result' }>;

/** What the tool executor needs from the step. */
export interface ToolContext extends WorkerScope, GateScope, RoutinesScope, BeforeCallScope {
  taskId: string;
  userId: string;
  agentId: string;
  definitionVersion: string;
  tools: AgentTool[];
  guardFor: (agentId: string) => GuardClient;
  /** Computer Runtime client; the Guard only decides, this carries out computer actions. */
  computer?: ComputerClient;
  newRequestId: () => string;
  /**
   * Position of the current model round (conversation length before it). Computer actions derive
   * their request id from it, so a retried activity re-derives the ids it already used.
   */
  round?: number;
  /** True for routine runs; forwarded to the Guard. */
  unattended?: boolean;
  /** Taint labels sent on every proposal of the current round; see {@link taintOf}. */
  taint?: string[];
  /** Origin of the current round, sent to the Guard as display-only data beside the taint. */
  origin?: OriginEntry[];
  /** Set when the parent's budget is exhausted: every spawn_subagent use is answered with this error. */
  spawnRefusal?: string;
  /** Set once the Guard has executed an action (ALLOW) in this attempt. */
  executed?: boolean;
  /** After-error lookup client; absent = no lookup. */
  brainClient?: BrainClient;
  /** Brain ids already served in this attempt; grows with every lookup answer. */
  servedIds?: string[];
  /** Receives `guard.unavailable` warnings; absent = silent. */
  logger?: { warn(obj: object, msg: string): void };
  /** Tells whether the workflow cancelled the step; absent = never cancelled. */
  cancel?: CancelSource;
}

/** Outcome of running a batch of tool uses. */
export interface ToolBatch {
  results: ToolResultBlock[];
  pending: PendingToolUse[];
  approvalIds: string[];
  /** send_agent_message calls: never proposed here; the task workflow sends them. */
  messageCalls: AgentMessageCall[];
  /** delegate_task calls: never proposed here; the runtime proposes DELEGATE and the workflow runs them. */
  delegateCalls: DelegateCall[];
  /** spawn_subagent calls: never proposed here; the runtime proposes SPAWN_SUBAGENT and the workflow runs them. */
  spawnCalls: SpawnCall[];
}

export type Call = { toolUseId: string; modelName: string; input: unknown };

export { toModelBlocks, type ResponseBlock } from './model-blocks.js';

/**
 * A connector ALLOW the Guard replayed ran in an earlier attempt, so the result is not here: the
 * model gets an error instead of an empty result. An absent `replayed` (older Guard) is false.
 * That earlier dispatch appended the request's tool.outcome, so none is written here.
 */
function connectorSettle({ call, requestId, out, resumed }: ComputerAllow): Settled {
  if (out.replayed === true) return { result: errorResult(call.toolUseId, ALREADY_EXECUTED_TEXT) };
  return settle(call, requestId, out, resumed);
}

/** Fields of every Guard proposal that come from the step, not the tool use. */
function proposalBase(ctx: ToolContext) {
  return {
    ...{ taskId: ctx.taskId, agentId: ctx.agentId, definitionVersion: ctx.definitionVersion },
    ...{ justification: '', unattended: ctx.unattended === true },
  };
}

function proposeToGuard(
  ctx: ToolContext,
  guard: GuardClient,
  call: Call,
  tool: AgentTool,
  requestId: string,
): Promise<ActionOutcome> {
  const destination = destinationOf(tool, call.input as { [key: string]: unknown }) ?? '';
  return guard.proposeAction({
    ...proposalBase(ctx),
    requestId,
    toolRef: tool.toolRef,
    arguments: call.input,
    destination,
    credentialHandle: tool.credentialHandle,
    taint: ctx.taint ?? [],
    originJson: originJson(ctx.origin),
  });
}

function unknownToolText(call: Call): string {
  return call.modelName === AGENT_MESSAGE_TOOL_NAME
    ? 'send_agent_message is not available'
    : 'unknown tool';
}

/** One normalised string reaches the arguments, destination, token and executed input. */
function normalisedCall(tool: AgentTool, call: Call): Call {
  return isJsonObject(call.input) ? { ...call, input: normaliseInput(tool, call.input) } : call;
}

/** Start the call at a safe point (see {@link startOrStop}), then propose it to the Guard. */
async function startAndPropose(ctx: ToolContext, a: StartedCall, alreadyStarted: boolean) {
  await startOrStop(ctx, a, alreadyStarted);
  return withGuardOrUnavailable(ctx, (guard) =>
    proposeToGuard(ctx, guard, a.call, a.tool, a.requestId).catch(rejectedArguments),
  );
}

async function propose(
  ctx: ToolContext,
  raw: Call,
  requestId: string,
  resumed: boolean,
  alreadyStarted = false,
): Promise<Settled> {
  const tool = ctx.tools.find((t) => t.modelName === raw.modelName);
  if (tool === undefined) return { result: errorResult(raw.toolUseId, unknownToolText(raw)) };
  const call = normalisedCall(tool, raw);
  // Input that cannot succeed goes back to the model, neither proposed nor retried.
  const bad = inputError(tool, call.input);
  if (bad !== undefined) return { result: errorResult(call.toolUseId, bad) };
  const ref = tool.toolRef;
  const refused = isRoutinesTool(ref) && unattendedRefusal(ctx.unattended === true, tool.action);
  if (refused) return { result: errorResult(call.toolUseId, refused) };
  const a = { call, tool, requestId };
  const out = await startAndPropose(ctx, a, alreadyStarted);
  if (out === GUARD_UNAVAILABLE) return guardUnavailable(ctx, a);
  // The connector rejected an ALLOWed call before acting: the model corrects it; nothing ran
  // (the Guard appended its tool.outcome).
  if (out === undefined) return { result: errorResult(call.toolUseId, REJECTED_ARGUMENTS_TEXT) };
  if (out.outcome !== Outcome.ALLOW) return settleDecided(ctx, a, out, resumed);
  if (!isWorkerExecutedTool(ref)) ctx.executed = true;
  return settleAllowed(ctx, { call, requestId, out, resumed, tool, retried: false });
}

/** The Guard could not be reached: nothing ran, so the call's tool.outcome comes from here. */
function guardUnavailable(ctx: ToolContext, a: StartedCall): Promise<Settled> {
  return endedResult(ctx, a, ENDINGS.guardUnavailable, TOOL_UNAVAILABLE_TEXT);
}

/** Settle an ALLOW: from the Guard's result, or by executing it in the worker or the runtime. */
function settleAllowed(ctx: ToolContext, a: ComputerAllow): Promise<Settled> | Settled {
  if (isWorkerExecutedTool(a.tool.toolRef)) return recordedWorkerCall(ctx, a);
  if (!isComputerTool(a.tool.toolRef) && !isFilesTool(a.tool.toolRef)) {
    return markConnectorResult(ctx, a.tool, a.call.input, connectorSettle(a));
  }
  // The Guard only decided; the Computer Runtime re-checks the decision and carries it out.
  return executeComputer(ctx, a);
}

/**
 * Propose the same action again, once. With the same request id: the ALLOW outlived the runtime's
 * decision age before it was executed (nothing ran), the Guard supersedes it, and the action still
 * runs at most once. With a fresh one: a view whose earlier run answered only its summary.
 */
async function repropose(
  ctx: ToolContext,
  a: ComputerAllow,
  requestId: string = a.requestId,
): Promise<Settled> {
  const out = await withGuardOrUnavailable(ctx, (guard) =>
    proposeToGuard(ctx, guard, a.call, a.tool, requestId),
  );
  if (out === GUARD_UNAVAILABLE) return guardUnavailable(ctx, { ...a, requestId });
  if (out.outcome !== Outcome.ALLOW) return settleDecided(ctx, { ...a, requestId }, out, a.resumed);
  return executeComputer(ctx, { ...a, requestId, out, retried: true });
}

/**
 * Settle a view. A replay (a retried step re-derived the id of an earlier run) answers a summary,
 * not the file, and nothing keeps the file for a retry, so the view runs once more under a fresh
 * id; a view changes nothing, so running it twice is safe.
 */
function settleView(
  ctx: ToolContext,
  a: ComputerAllow,
  res: ExecuteResult,
): Promise<Settled> | Settled {
  if (!res.alreadyExecuted) return { result: viewResult(a.call, res.result) };
  if (a.retried) return { result: errorResult(a.call.toolUseId, VIEW_REPLAYED_TEXT) };
  return repropose(ctx, a, ctx.newRequestId());
}

/**
 * Carry out an ALLOWed computer or files action. Never reached for ASK/BLOCK or tools the
 * runtime does not execute.
 */
async function executeComputer(ctx: ToolContext, a: ComputerAllow): Promise<Settled> {
  const files = isFilesTool(a.tool.toolRef);
  if (ctx.computer === undefined) {
    // Nothing ran; the model learns the runtime is unavailable instead of the task failing.
    const text = files ? 'files_not_configured' : 'computer_not_configured';
    return endedResult(ctx, a, ENDINGS.notConfigured, text);
  }
  const client = ctx.computer;
  try {
    // `alreadyExecuted` answers a repeated request from the record: the recorded summary is the
    // result and the action did not run again.
    const input = executeInput(ctx, a);
    const res = await (files
      ? client.executeFileAction(input)
      : client.executeComputerAction(input));
    const pdf = await pdfToolResult(a, res, ctx.logger);
    if (pdf !== undefined) return { result: pdf };
    if (!files && res.contentType !== undefined && res.contentType !== '') {
      return { result: computerResult(a.call, res.result, res.contentType) };
    }
    if (files && a.tool.action === VIEW_ACTION) return await settleView(ctx, a, res);
    return await taintFiles(settleRuntime(a, res.result), a, res, ctx);
  } catch (err) {
    return executeFailed(ctx, a, err, files);
  }
}

/** A refused execution (nothing ran) becomes a re-proposal, a control wait or a tool error. */
async function executeFailed(
  ctx: ToolContext,
  a: ComputerAllow,
  err: unknown,
  files: boolean,
): Promise<Settled> {
  if (isDecisionExpired(err) && !a.retried) return repropose(ctx, a);
  // The user took the lock between the Guard's ALLOW and the execution: nothing ran, so the call
  // parks like a Guard BLOCK would. It is never proposed again, so its request id ends here.
  if (!files && isControlHeld(err)) {
    await recordToolEnded(ctx, a, ENDINGS.controlHeld);
    return { pending: { ...a.call, requestId: a.requestId, awaitControl: true }, approvalId: '' };
  }
  if (err instanceof ConnectError && REFUSAL_CODES.has(err.code)) {
    return endedResult(ctx, a, ENDINGS.refused, refusalText(err, files));
  }
  if (!files && isResultTooLarge(err)) {
    return { result: errorResult(a.call.toolUseId, RESULT_TOO_LARGE_TEXT) };
  }
  throw err;
}

/**
 * Request id of a tool use: deterministic per task, round, ordinal and action for computer, files
 * and connector tools, so a retried step re-derives the id the Guard already recorded. Fresh for
 * unknown tools and non-object input. Connector ids hash the destination the Guard hashes.
 */
function requestIdFor(ctx: ToolContext, call: Call, ordinal: number): string {
  const tool = ctx.tools.find((t) => t.modelName === call.modelName);
  if (tool === undefined || !isJsonObject(call.input)) return ctx.newRequestId();
  const runtimeTool = isComputerTool(tool.toolRef) || isFilesTool(tool.toolRef);
  const input = runtimeTool ? call.input : normaliseInput(tool, call.input);
  const parts = {
    taskId: ctx.taskId,
    round: ctx.round ?? 0,
    ordinal,
    toolRef: tool.toolRef,
    arguments: input,
    destination: runtimeTool ? tool.destination : (destinationOf(tool, input) ?? ''),
    credentialHandle: tool.credentialHandle,
  };
  return runtimeTool ? computerRequestId(parts) : connectorRequestId(parts);
}

/** A settled result, with the Brain's after-error text when it is a failure worth a lookup. */
function withBrain(ctx: ToolContext, call: Call, r: ToolResultBlock): Promise<ToolResultBlock> {
  return r.content === TOOL_UNAVAILABLE_TEXT ? Promise.resolve(r) : withAfterError(ctx, call, r);
}

/**
 * Propose each tool use to the Guard in order. send_agent_message and delegate_task uses are
 * collected instead: agent-runtime proposes and writes them (it owns the message tables), so the
 * worker never proposes them and never sees their text in a Guard argument.
 * @param ctx - step context.
 * @param uses - tool_use blocks from the model.
 * @param history - the step's conversation so far; a before-call lesson checks it for a loaded skill.
 * @returns completed results, pending approvals and their ids, and message and delegate calls.
 */
export async function runToolUses(
  ctx: ToolContext,
  uses: ToolUseBlock[],
  history: readonly ModelMessage[] = [],
): Promise<ToolBatch> {
  const batch: ToolBatch = {
    ...{ results: [], pending: [], approvalIds: [] },
    ...{ messageCalls: [], delegateCalls: [], spawnCalls: [] },
  };
  for (const [ordinal, u] of uses.entries()) {
    if (collectBuiltinCall(ctx, u, batch)) continue;
    const call = { toolUseId: u.id, modelName: u.name, input: u.input };
    const lesson = await beforeCallResult(ctx, call, history, batch.results);
    if (lesson !== undefined) {
      batch.results.push(lesson);
      continue;
    }
    const s = await propose(ctx, call, requestIdFor(ctx, call, ordinal), false);
    await addSettled(ctx, call, s, batch);
  }
  return batch;
}

async function addSettled(ctx: ToolContext, call: Call, s: Settled, batch: ToolBatch) {
  if ('result' in s) batch.results.push(await withBrain(ctx, call, s.result));
  else {
    batch.pending.push(s.pending);
    if (s.approvalId !== '') batch.approvalIds.push(s.approvalId);
  }
}

/**
 * Re-propose approvals under their request ids; answer a call parked for control unproposed.
 * @param ctx - step context.
 * @param pending - entries from the suspended step state.
 * @param controlWait - how the workflow's control wait ended; absent means released.
 * @param parked - receives approved calls that parked for control (the step suspends on them).
 * @returns one result per entry that settled.
 */
export async function resumePending(
  ctx: ToolContext,
  pending: PendingToolUse[],
  controlWait?: Parameters<typeof controlWaitResult>[1],
  parked: PendingToolUse[] = [],
): Promise<ToolResultBlock[]> {
  const results: ToolResultBlock[] = [];
  for (const [ordinal, p] of pending.entries()) {
    if (p.awaitControl === true) {
      results.push(controlWaitResult(p.toolUseId, controlWait));
      continue;
    }
    // An approval resumes under the request id its tool.started already carries.
    const run = () => propose(ctx, p, p.requestId, true, true);
    const s = await resumeAtSafePoint(ctx, pending.slice(ordinal), run);
    if ('result' in s) results.push(s.result);
    else parked.push(s.pending);
  }
  return results;
}
