import { Outcome, type ActionOutcome } from '@magnet/guard-proto';
import {
  CONTROL_HELD_REASON,
  CONTROL_RETURNED_TEXT,
  CONTROL_STILL_HELD_TEXT,
} from '@magnet/runtime-contracts';
import type { ControlWaitResult, PendingToolUse, SpawnCall } from '@magnet/runtime-contracts';
import { isMemoryTool, runMemoryCall } from '../memory/executor.js';
import { isPlanTool, runPlanCall } from '../plan/executor.js';
import { executeRoutines, isRoutinesTool } from '../routines/executor.js';
import { isSecretsTool, runSecretsCall } from '../secrets/executor.js';
import { isSkillsTool, runSkillsCall } from '../skills/executor.js';
import { isWorkItemTool, runWorkItemCall } from '../work-item/executor.js';
import { isAskUserTool, QUESTION_ASKED_TEXT, runAskUserCall } from '../questions/tool.js';
import type { QuestionCall } from '../questions/tool.js';
import { runRooms } from './worker-tools.js';
import { isJsonObject } from './builtin-calls.js';
import type { ComputerAllow } from './computer-allow.js';
import { recordToolOutcome } from './tool-outcome.js';
import { MAX_TOOL_RESULT_CHARS, wrapUntrusted } from './untrusted-output.js';
import type { Call, ToolContext, ToolResultBlock } from './tools.js';

const TIMEOUT_TEXT =
  'approval not granted in time; nothing ran. Do not repeat the call: tell the user what is waiting and continue with what you can do.';

/** What the model is told for each reason the Guard refuses an action (nothing ran). */
const GUARD_REFUSAL_HINTS: Record<string, string> = {
  unattended_high_risk:
    'no user is present, so this action cannot run in this task; do not retry, report it instead; if work the user asked for is stalled and you cannot fix it now, tell the user in the room, naming them, what is blocked and what to allow',
  unattended_secret_ask:
    'this secret asks the user each time and no user is present to approve, so it cannot be used in this task; do not retry or look for another way to use it: report what needed the secret, so the user can run it themselves or change the secret',
  unattended_ask_user:
    'no user is present to answer, so you cannot ask a question in this task; do not retry: make the safest choice yourself and say which one in your reply, or report what is blocked',
  unattended_destination_not_allowed:
    'no user is present and this host was never allowed; do not retry, report the host; if work the user asked for is stalled and you cannot fix it now, tell the user in the room, naming them, what is blocked and what to allow',
  unattended_login_read:
    'no user is present, so the signed-in browser profile cannot be used in this task, by read_page use_login or by a command that touches the profile; do not retry: read the page without it, or report what needs a login',
  unattended_desktop_input:
    'no user is present, so the desktop cannot be driven in this task (no mouse or keyboard input, and no exec of xdotool or a browser debugging port); do not retry and do not work around it: report what needs doing on the screen',
  grant_missing:
    'this routine has no grant for starting programs, so nothing was started; do not retry or work around it: report what you needed to run, so the user can give the routine a grant',
  grant_revoked:
    "the user revoked this routine's grant, so nothing was started; do not retry: report what you needed to run",
  grant_expired:
    "this routine's grant has ended, so nothing was started; do not retry: report what you needed to run, so the user can renew the grant",
  grant_not_yet_valid:
    "this routine's grant has not started yet, so nothing was started; do not retry: report what you needed to run",
  grant_spec_changed:
    'the routine was edited after the user gave its grant, so the grant no longer applies; do not retry: report it, so the user can review the routine and grant it again',
  grant_origin_unresolved:
    'this task may belong to a routine, but which routine could not be read, so nothing was started; do not retry or work around it: report what you needed to run',
  grant_unreadable:
    "this routine's grant could not be read, so nothing was started; do not retry: report what you needed to run",
  grant_command_not_granted:
    'the grant of this routine does not name this exact command, folder, network and mode, so nothing was started; do not retry with another spelling: run only what the grant names, or report what is missing from it',
  grant_action_not_covered:
    'a grant never covers this action (root, or the real desktop), so nothing was started; do not retry: use a hidden display or report what needs doing',
  grant_limit_exceeded:
    'this call runs longer than the grant of this routine allows, so nothing was started; do not retry: ask for less time, or report that the grant needs a longer limit',
  skill_proposal_needs_attended_task:
    'skills can only be proposed in a task the user gave you directly; continue without it',
  desktop_held_by_other_sub_agent:
    'another sub-agent is using the mouse and keyboard; wait for it or use exec',
  pr_needs_user:
    'opening or merging a pull request needs the user, and nobody is attending this run: leave the plan ready to ship, say so in your reply, and stop',
  gate_no_plan:
    'this branch belongs to no plan of yours: pull requests of a gated agent go through plan ship',
  gate_not_passed:
    'the ship gate has not passed for this branch: call plan ship and fix what it lists',
  gate_head_mismatch:
    'the branch on the code host is not the commit the gate passed on: push the plan branch; if you committed since, reopen the plan, then ship again',
  gate_base_stale:
    'the base branch moved since the gate ran: fetch it, reopen the plan, then ship again',
  pr_approval_stale: 'the user approved another commit: propose the call again',
  gate_base_mismatch: 'the pull request targets another base branch than the plan',
  gate_probe_failed: 'the code host could not be asked for the branch head; try again',
  work_item_ref_mismatch:
    'a work item linked to this pull request pins another commit than its head: check the head, then update the item or push, and propose the merge again',
  pr_expected_head_mismatch:
    'the merge names another head commit than the pull request has now: do not send expectedHeadSha, or send the current head, then propose the merge again',
  pr_args_unreadable:
    'give owner, repo and the head branch as plain names; to merge, send the pull request number as a JSON integer',
  account_erasure_pending:
    'the owner has asked to erase this account, so no action can run now: stop, and say so in your reply',
  run_job_minutes_over_setting:
    'this user caps a job at fewer minutes than you asked for (or than the default of 30): ask for fewer minutes, or split the work',
};

/** What a tool.outcome records for a call that settled into a spawn; never given to the model. */
const REVIEW_REQUESTED_TEXT = 'review requested; the reviewer is being started';
/** What a tool.outcome records for a plan run settled into a spawn; never given to the model. */
const RUN_REQUESTED_TEXT = 'run requested; magnet is running it';

/** A tool use settled without a sub-agent: its result, or the pending approval it waits on. */
export type Answered =
  { result: ToolResultBlock } | { pending: PendingToolUse; approvalId: string; reason?: string };

/**
 * A settled tool use: its result, or the pending approval it waits on, or the spawn of a
 * worker-executed call the runtime finishes by running a sub-agent (its tool result arrives
 * through the delegation), or the question an ask_user call wrote (its tool result arrives when
 * the user answers or the question expires).
 */
export type Settled = Answered | { spawn: SpawnCall } | { question: QuestionCall };

/** A tool_result block that tells the model the call failed. */
export function errorResult(id: string, content: string): ToolResultBlock {
  return { type: 'tool_result', toolUseId: id, content, isError: true };
}

/** The wrapped tool result of an ALLOWed call, cut at `max` characters. */
function allowedResult(call: Call, result: Uint8Array, max: number): Answered {
  const text = wrapUntrusted(call.modelName, new TextDecoder().decode(result), max);
  return {
    result: { type: 'tool_result', toolUseId: call.toolUseId, content: text, isError: false },
  };
}

/**
 * Settle an ALLOWed or refused outcome into a tool result, or a pending approval. An ALLOWed
 * result is wrapped and cut at `max` characters (MAX_TOOL_RESULT_CHARS by default).
 */
export function settle(
  call: Call,
  requestId: string,
  out: ActionOutcome,
  resumed: boolean,
  result: Uint8Array = out.result,
  max = MAX_TOOL_RESULT_CHARS,
): Answered {
  const id = call.toolUseId;
  if (out.outcome === Outcome.ALLOW) return allowedResult(call, result, max);
  if (out.outcome === Outcome.ASK) {
    if (resumed) return { result: errorResult(id, TIMEOUT_TEXT) };
    if (out.approvalId === '') return { result: errorResult(id, 'approval unavailable') };
    return { pending: { ...call, requestId }, approvalId: out.approvalId, reason: out.reason };
  }
  if (out.reason === CONTROL_HELD_REASON) {
    // The user is driving: the call parks; after the wait it is answered, never re-proposed.
    return { pending: { ...call, requestId, awaitControl: true }, approvalId: '' };
  }
  const name = Outcome[out.outcome] ?? 'UNKNOWN';
  const hint = GUARD_REFUSAL_HINTS[out.reason];
  const text = `action not permitted (${name}): ${out.reason}${hint === undefined ? '' : ` (${hint})`}`;
  return { result: errorResult(id, text) };
}

/**
 * The tool error a call parked for control is answered with once the workflow's wait ended.
 * @param id - the tool use id.
 * @param wait - how the wait ended; absent means released.
 * @returns CONTROL_STILL_HELD_TEXT when still held, else CONTROL_RETURNED_TEXT.
 */
export function controlWaitResult(
  id: string,
  wait: ControlWaitResult | undefined,
): ToolResultBlock {
  return errorResult(id, wait === 'held' ? CONTROL_STILL_HELD_TEXT : CONTROL_RETURNED_TEXT);
}

/**
 * Run an ALLOWed worker-executed tool, then append its tool.outcome; the result is unchanged. A
 * call that settled into a spawn records a fixed text, so the call does not look as if it never ended.
 */
export async function recordedWorkerCall(ctx: ToolContext, a: ComputerAllow): Promise<Settled> {
  const started = performance.now();
  const settled = await runWorkerCall(ctx, a);
  const recorded = recordedResult(a, settled);
  if (recorded !== undefined) {
    await recordOutcome(ctx, a, recorded, Math.round(performance.now() - started));
  }
  return settled;
}

/** The result a settled worker call records as its tool.outcome; none while it waits. */
function recordedResult(a: ComputerAllow, settled: Settled): ToolResultBlock | undefined {
  if ('result' in settled) return settled.result;
  const block = { type: 'tool_result' as const, toolUseId: a.call.toolUseId };
  if ('question' in settled) return { ...block, content: QUESTION_ASKED_TEXT, isError: false };
  if (!('spawn' in settled)) return undefined;
  const content = settled.spawn.planRun === undefined ? REVIEW_REQUESTED_TEXT : RUN_REQUESTED_TEXT;
  return { ...block, content, isError: false };
}

/** Run an ALLOWed routines, skills, secrets, plan, memory, ask_user, work_item or rooms action in the worker. */
function runWorkerCall(ctx: ToolContext, a: ComputerAllow): Promise<Settled> | Settled {
  if (isRoutinesTool(a.tool.toolRef)) return executeRoutinesCall(ctx, a);
  if (isSkillsTool(a.tool.toolRef)) return runSkillsCall(ctx, { ...a.call, action: a.tool.action });
  if (isSecretsTool(a.tool.toolRef))
    return runSecretsCall(ctx, { ...a.call, action: a.tool.action });
  if (isPlanTool(a.tool.toolRef)) return runPlanCall(ctx, { ...a.call, action: a.tool.action });
  if (isMemoryTool(a.tool.toolRef)) return runMemoryCall(ctx, { ...a.call, action: a.tool.action });
  if (isAskUserTool(a.tool.toolRef)) return runAskUserCall(ctx, a);
  if (isWorkItemTool(a.tool.toolRef)) {
    return runWorkItemCall(ctx, { ...a.call, action: a.tool.action });
  }
  return runRooms(ctx, a);
}

/** Append the tool.outcome of a settled call; a failure is logged and never reaches the result. */
async function recordOutcome(
  ctx: ToolContext,
  a: ComputerAllow,
  result: ToolResultBlock,
  durationMs: number,
): Promise<void> {
  try {
    await recordToolOutcome(ctx, a.tool, a.call, result, durationMs, a.requestId);
  } catch {
    ctx.logger?.warn({ toolRef: a.tool.toolRef }, 'tool_outcome.record_failed');
  }
}

/** Run an ALLOWed routines action (mutations via platform-api); only a success sets `executed`. */
async function executeRoutinesCall(ctx: ToolContext, a: ComputerAllow): Promise<Settled> {
  const res = await executeRoutines({
    ...{ pool: ctx.pool, client: ctx.routines, userId: ctx.userId, agentId: ctx.agentId },
    ...{ taskId: ctx.taskId, decisionId: a.out.decisionId, toolRef: a.tool.toolRef },
    ...{ unattended: ctx.unattended === true, requestId: a.requestId, action: a.tool.action },
    input: isJsonObject(a.call.input) ? a.call.input : {},
    ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
  });
  if (!res.ok) return { result: errorResult(a.call.toolUseId, res.text) };
  ctx.executed = true;
  const bytes = new TextEncoder().encode(JSON.stringify(res.result));
  return settle(a.call, a.requestId, a.out, a.resumed, bytes);
}
