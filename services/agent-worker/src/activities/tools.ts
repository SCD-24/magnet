import { Outcome } from '@magnet/guard-proto';
import { AGENT_MESSAGE_TOOL_NAME } from '@magnet/runtime-contracts';
import type {
  AgentMessageCall,
  AgentTool,
  AttachmentRef,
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
import type { RoutinesScope } from '../routines/executor.js';
import { isWorkerExecutedTool, type WorkerScope } from './worker-tools.js';
import { controlWaitResult, errorResult, recordedWorkerCall, settle } from './worker-outcome.js';
import type { Answered, Settled } from './worker-outcome.js';
import { recordToolEnded, resumeAtSafePoint, startOrStop } from './tool-outcome.js';
import { endedResult, ENDINGS, settleDecided, type StartedCall } from './tool-ended.js';
import { beforeCallResult, type BeforeCallScope } from '../brain/before-call.js';
import type { BrainClient } from '../brain/client.js';
import { withAfterError } from '../brain/lookup.js';
import type { RetrievalClient } from '../memory/client.js';
import type { GuardClient } from '../guard/client.js';
import { GUARD_UNAVAILABLE, withGuardOrUnavailable } from './guard-availability.js';
import { proposeToGuard, requestIdFor } from './tool-propose.js';
import { markConnectorResult, normaliseInput } from './taint.js';
import { inputError } from './arguments.js';
import { collectBuiltinCall, isJsonObject } from './builtin-calls.js';
import { askAloneResult, crowdedAskIds } from '../questions/tool.js';
import type { QuestionCall } from '../questions/tool.js';
import {
  isControlHeld,
  isDecisionExpired,
  isResultTooLarge,
  isWakeLimit,
  rejectedArguments,
  REFUSAL_CODES,
  REJECTED_ARGUMENTS_TEXT,
  refusalText,
} from './runtime-refusal.js';
import { computerResult, taintFiles, viewResult } from './untrusted-output.js';
import { executeInput, settleRuntime, VIEW_ACTION, VIEW_REPLAYED_TEXT } from './computer-allow.js';
import { pdfToolResult } from './pdf-text.js';
import { closeExecWindows } from './secret-window.js';
import type { ComputerAllow } from './computer-allow.js';
import type { CancelSource } from './cancellation.js';
import type { LabelsScope } from './labels-seen.js';

export {
  MAX_COMPUTER_TEXT_CHARS,
  MAX_SCREENSHOT_BASE64_CHARS,
  MAX_TOOL_RESULT_CHARS,
} from './untrusted-output.js';

const RESULT_TOO_LARGE_TEXT = 'result_too_large: output too large; narrow the command';
const ALREADY_EXECUTED_TEXT =
  'already_executed: this action ran in an earlier attempt; its result is unavailable';
export const TOOL_UNAVAILABLE_TEXT = 'tool unavailable in this environment';

export type ToolUseBlock = Extract<ModelBlock, { type: 'tool_use' }>;
export type ToolResultBlock = Extract<ModelBlock, { type: 'tool_result' }>;

export interface ToolContext extends WorkerScope, LabelsScope, RoutinesScope, BeforeCallScope {
  taskId: string;
  userId: string;
  agentId: string;
  definitionVersion: string;
  tools: AgentTool[];
  guardFor: (agentId: string) => GuardClient;
  computer?: ComputerClient;
  newRequestId: () => string;
  round?: number;
  unattended?: boolean;
  replySurface?: 'web' | 'channel';
  taint?: string[];
  storedTaint?: string[];
  storedReadTaint?: string[];
  storedLabelsMissing?: boolean;
  origin?: OriginEntry[];
  taintComplete?: boolean;
  spawnRefusal?: string;
  executed?: boolean;
  brainClient?: BrainClient;
  servedIds?: string[];
  retrievalClient?: RetrievalClient;
  skillKeys?: string[];
  logger?: { warn(obj: object, msg: string): void };
  cancel?: CancelSource;
  pasteRefs?: readonly AttachmentRef[];
}

export interface ToolBatch {
  results: ToolResultBlock[];
  pending: PendingToolUse[];
  approvalIds: string[];
  approvalReasons?: string[];
  messageCalls: AgentMessageCall[];
  delegateCalls: DelegateCall[];
  spawnCalls: SpawnCall[];
  questionCalls: QuestionCall[];
}

export type Call = { toolUseId: string; modelName: string; input: unknown };

export { toModelBlocks, type ResponseBlock } from './model-blocks.js';

function connectorSettle({ call, requestId, out, resumed }: ComputerAllow): Answered {
  if (out.replayed === true) return { result: errorResult(call.toolUseId, ALREADY_EXECUTED_TEXT) };
  return settle(call, requestId, out, resumed);
}

function unknownToolText(call: Call): string {
  return call.modelName === AGENT_MESSAGE_TOOL_NAME
    ? 'send_agent_message is not available'
    : 'unknown tool';
}

function normalisedCall(tool: AgentTool, call: Call): Call {
  return isJsonObject(call.input) ? { ...call, input: normaliseInput(tool, call.input) } : call;
}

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
  const bad = inputError(tool, call.input);
  if (bad !== undefined) return { result: errorResult(call.toolUseId, bad) };
  const ref = tool.toolRef;
  const a = { call, tool, requestId };
  const out = await startAndPropose(ctx, a, alreadyStarted);
  if (out === GUARD_UNAVAILABLE) return guardUnavailable(ctx, a);
  if (out === undefined) return { result: errorResult(call.toolUseId, REJECTED_ARGUMENTS_TEXT) };
  if (out.outcome !== Outcome.ALLOW) return settleDecided(ctx, a, out, resumed);
  if (!isWorkerExecutedTool(ref)) ctx.executed = true;
  return settleAllowed(ctx, { call, requestId, out, resumed, tool, retried: false });
}

function guardUnavailable(ctx: ToolContext, a: StartedCall): Promise<Settled> {
  return endedResult(ctx, a, ENDINGS.guardUnavailable, TOOL_UNAVAILABLE_TEXT);
}

function settleAllowed(ctx: ToolContext, a: ComputerAllow): Promise<Settled> | Settled {
  if (isWorkerExecutedTool(a.tool.toolRef)) return recordedWorkerCall(ctx, a);
  if (!isComputerTool(a.tool.toolRef) && !isFilesTool(a.tool.toolRef)) {
    return markConnectorResult(ctx, a.tool, a.call.input, connectorSettle(a));
  }
  return executeComputer(ctx, a);
}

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
  return runComputer(ctx, { ...a, requestId, out, retried: true });
}

function settleView(
  ctx: ToolContext,
  a: ComputerAllow,
  res: ExecuteResult,
): Promise<Settled> | Settled {
  if (!res.alreadyExecuted) return { result: viewResult(a.call, res.result, ctx.pasteRefs) };
  if (a.retried) return { result: errorResult(a.call.toolUseId, VIEW_REPLAYED_TEXT) };
  return repropose(ctx, a, ctx.newRequestId());
}

async function executeComputer(ctx: ToolContext, a: ComputerAllow): Promise<Settled> {
  try {
    return await runComputer(ctx, a);
  } finally {
    await closeExecWindows(ctx, a);
  }
}

async function runComputer(ctx: ToolContext, a: ComputerAllow): Promise<Settled> {
  const files = isFilesTool(a.tool.toolRef);
  if (ctx.computer === undefined) {
    const text = files ? 'files_not_configured' : 'computer_not_configured';
    return endedResult(ctx, a, ENDINGS.notConfigured, text);
  }
  const client = ctx.computer;
  try {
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
    const settled = settleRuntime(a, res.result);
    return 'result' in settled ? await taintFiles(settled, a, res, ctx) : settled;
  } catch (err) {
    return executeFailed(ctx, a, err, files);
  }
}

async function executeFailed(
  ctx: ToolContext,
  a: ComputerAllow,
  err: unknown,
  files: boolean,
): Promise<Settled> {
  if (isDecisionExpired(err) && !a.retried) return repropose(ctx, a);
  if (!files && isControlHeld(err)) {
    await recordToolEnded(ctx, a, ENDINGS.controlHeld);
    return { pending: { ...a.call, requestId: a.requestId, awaitControl: true }, approvalId: '' };
  }
  if (isWakeLimit(err) || (err instanceof ConnectError && REFUSAL_CODES.has(err.code))) {
    return endedResult(ctx, a, ENDINGS.refused, refusalText(err, files));
  }
  if (!files && isResultTooLarge(err)) {
    return { result: errorResult(a.call.toolUseId, RESULT_TOO_LARGE_TEXT) };
  }
  throw err;
}

function withBrain(ctx: ToolContext, call: Call, r: ToolResultBlock): Promise<ToolResultBlock> {
  return r.content === TOOL_UNAVAILABLE_TEXT ? Promise.resolve(r) : withAfterError(ctx, call, r);
}

function emptyBatch(): ToolBatch {
  return {
    ...{ results: [], pending: [], approvalIds: [] },
    ...{ messageCalls: [], delegateCalls: [], spawnCalls: [], questionCalls: [] },
  };
}

export async function runToolUses(
  ctx: ToolContext,
  uses: ToolUseBlock[],
  history: readonly ModelMessage[] = [],
): Promise<ToolBatch> {
  const batch = emptyBatch();
  const crowded = crowdedAskIds(ctx, uses);
  for (const [ordinal, u] of uses.entries()) {
    if (crowded.has(u.id)) {
      batch.results.push(askAloneResult(u.id));
      continue;
    }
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
  else if ('spawn' in s) batch.spawnCalls.push(s.spawn);
  else if ('question' in s) batch.questionCalls.push(s.question);
  else {
    batch.pending.push(s.pending);
    if (s.approvalId !== '') batch.approvalIds.push(s.approvalId);
    if (s.approvalId !== '' && s.reason) (batch.approvalReasons ??= []).push(s.reason);
  }
}

export async function resumePending(
  ctx: ToolContext,
  pending: PendingToolUse[],
  controlWait?: Parameters<typeof controlWaitResult>[1],
  parked: PendingToolUse[] = [],
  spawns: SpawnCall[] = [],
  questions: QuestionCall[] = [],
): Promise<ToolResultBlock[]> {
  const results: ToolResultBlock[] = [];
  for (const [ordinal, p] of pending.entries()) {
    if (p.awaitControl === true) {
      results.push(controlWaitResult(p.toolUseId, controlWait));
      continue;
    }
    const run = () => propose(ctx, p, p.requestId, true, true);
    const s = await resumeAtSafePoint(ctx, pending.slice(ordinal), run);
    if ('result' in s) results.push(s.result);
    else if ('spawn' in s) spawns.push(s.spawn);
    else if ('question' in s) questions.push(s.question);
    else parked.push(s.pending);
  }
  return results;
}
