import {
  CancellationScope,
  ParentClosePolicy,
  TemporalFailure,
  WorkflowIdReusePolicy,
  isCancellation,
  startChild,
} from '@temporalio/workflow';
import {
  AGENT_RUNTIME_QUEUE,
  DEFAULT_DELEGATION_LIMITS,
  TASK_WORKFLOW_NAME,
  workflowIdFor,
} from '@magnet/runtime-contracts';
import type {
  DelegateCall,
  DelegationOutcome,
  OriginEntry,
  PrepareDelegationResult,
  PrepareSubAgentResult,
  RunAgentStepInput,
  RuntimeActivities,
  SpawnCall,
  StepResult,
  StepState,
  TaskWorkflowInput,
  ToolResultModelBlock,
} from '@magnet/runtime-contracts';
import { cancelDelegates, childScope, fanBeside } from './delegation-parent-cancel.js';
import { runPlanRuns, splitPlanRuns } from './delegation-plan-run.js';
import { awaitRuns } from './delegation-runs.js';
import type { ChildRun } from './delegation-runs.js';
import { mergeRound, readyChild } from './delegation-workspace.js';

/** Tool result text of a call whose approval was not granted before the wait ran out. */
export const APPROVAL_NOT_GRANTED_TEXT =
  'approval not granted in time; nothing ran. Do not repeat the call: tell the user what is waiting and continue with what you can do.';
/** Tool result text of a sub-agent whose result could not be collected. */
export const SUB_AGENT_COLLECT_FAILED_TEXT = 'the sub-agent result could not be collected';

/**
 * The delegation and sub-agent activities, required once a step actually delegates or spawns;
 * agent-runtime always serves them (rejecting stand-ins when not configured).
 */
export type DelegationActivities = Required<
  Pick<
    RuntimeActivities,
    | 'prepareDelegation'
    | 'collectDelegationResult'
    | 'prepareSubAgent'
    | 'collectSubAgentResult'
    | 'requestWrapUp'
  >
>;

type MessagesStep = Extract<StepResult, { kind: 'agent_messages' }>;
type DelegationsStep = Extract<StepResult, { kind: 'delegations' }>;
type Delegated = Extract<PrepareDelegationResult, { status: 'delegated' }>;
type Started = Extract<PrepareSubAgentResult, { status: 'started' }>;

/** What runDelegations needs from the task workflow. */
export interface DelegationDeps {
  acts: DelegationActivities;
  setTaskStatus(status: string): Promise<void>;
  /** Run a round's agent messages and approvals exactly as an agent_messages step. */
  runMessages(step: MessagesStep): Promise<StepState>;
  /** Count, deliver and wait out approvals (as for an awaiting_approval step). */
  waitApprovals(ids: string[]): Promise<void>;
  /** Called once when the step spawns sub-agents, so the workflow ends them on the way out. */
  onSpawn?(): void;
  /** Whether the task was told why it is being cancelled (TASK_CANCEL_SIGNAL). */
  toldCancel(): boolean;
}

/** One call of the step, delegation or spawn. */
type AnyCall = { kind: 'delegate'; call: DelegateCall } | { kind: 'spawn'; call: SpawnCall };

export type Prepared =
  | { kind: 'delegate'; call: DelegateCall; res: Delegated }
  | { kind: 'spawn'; call: SpawnCall; res: Started };

type PrepareResult = PrepareDelegationResult | PrepareSubAgentResult;

/** A spawn's collected tool result, or the error that stopped its collection (a cancellation). */
type Collected = { block: ToolResultModelBlock } | { error: unknown };

/** The prepare fields a delegation and a spawn share. */
function sharedFields(
  input: TaskWorkflowInput,
  base: RunAgentStepInput,
  call: DelegateCall | SpawnCall,
) {
  return {
    userId: input.userId,
    taskId: input.taskId,
    threadId: input.threadId,
    definitionVersion: base.definitionVersion,
    requestId: call.requestId,
    input: call.input,
    ...(call.taint === undefined ? {} : { taint: call.taint }),
    ...(call.origin === undefined ? {} : { origin: call.origin }),
  };
}

function prepareOne(
  input: TaskWorkflowInput,
  base: RunAgentStepInput,
  entry: AnyCall,
  acts: DelegationActivities,
): Promise<PrepareResult> {
  const common = sharedFields(input, base, entry.call);
  if (entry.kind === 'delegate') {
    return acts.prepareDelegation({ ...common, senderAgentId: input.ownerAgentId });
  }
  return acts.prepareSubAgent({
    ...{ ...common, parentAgentId: input.ownerAgentId },
    ...(input.unattended === true ? { unattended: true } : {}),
    // Only a plan review carries it: the runtime then builds the reviewer's call itself.
    ...(entry.call.review === undefined ? {} : { review: entry.call.review }),
  });
}

/** Prepare one call; a started spawn whose folder is pending has it made first (readyChild). */
async function prepareReady(
  input: TaskWorkflowInput,
  base: RunAgentStepInput,
  entry: AnyCall,
  acts: DelegationActivities,
): Promise<PrepareResult> {
  const res = await prepareOne(input, base, entry, acts);
  if (entry.kind !== 'spawn' || res.status !== 'started') return res;
  return readyChild(input, entry.call, res, acts);
}

function refusal(call: { toolUseId: string }, res: PrepareResult): ToolResultModelBlock {
  const content = res.status === 'rejected' ? res.error : APPROVAL_NOT_GRANTED_TEXT;
  return { type: 'tool_result', toolUseId: call.toolUseId, content, isError: true };
}

/** Every call of the step: delegations first, then spawns. */
function callsOf(step: DelegationsStep): AnyCall[] {
  return [
    ...step.calls.map((call): AnyCall => ({ kind: 'delegate', call })),
    ...(step.spawnCalls ?? []).map((call): AnyCall => ({ kind: 'spawn', call })),
  ];
}

/** File a prepared call as a child to start, or its refusal as an error result. */
function settleCall(
  out: { started: Prepared[]; completed: ToolResultModelBlock[] },
  entry: AnyCall,
  res: PrepareResult,
): void {
  if (res.status === 'delegated' && entry.kind === 'delegate') {
    out.started.push({ kind: 'delegate', call: entry.call, res });
  } else if (res.status === 'started' && entry.kind === 'spawn') {
    out.started.push({ kind: 'spawn', call: entry.call, res });
  } else out.completed.push(refusal(entry.call, res));
}

/**
 * Prepare every delegation and spawn. A call the Guard ASKs about waits for its approval, then is
 * retried once under the same request id; refused calls get their error tool result in `completed`.
 * @returns the children to start as child workflows.
 */
async function prepareAll(
  input: TaskWorkflowInput,
  base: RunAgentStepInput,
  step: DelegationsStep,
  deps: DelegationDeps,
  completed: ToolResultModelBlock[],
): Promise<Prepared[]> {
  const started: Prepared[] = [];
  const asked: { entry: AnyCall; approvalId: string }[] = [];
  const settle = (entry: AnyCall, res: PrepareResult): void =>
    settleCall({ started, completed }, entry, res);
  const entries = callsOf(step);
  if (entries.some((e) => e.kind === 'spawn')) deps.onSpawn?.();
  for (const entry of entries) {
    const res = await prepareReady(input, base, entry, deps.acts);
    if (res.status === 'awaiting_approval') asked.push({ entry, approvalId: res.approvalId });
    else settle(entry, res);
  }
  if (asked.length > 0) await deps.waitApprovals(asked.map((a) => a.approvalId));
  for (const { entry } of asked) settle(entry, await prepareReady(input, base, entry, deps.acts));
  return started;
}

/**
 * Start the child task workflow and wait for it; a Temporal failure means it did not finish. Any
 * other error ends only a sub-agent as failed (its call becomes an error result), never the parent.
 */
async function childOutcome(
  { kind, res }: Prepared,
  onStart: (child: ChildRun['started']) => void,
): Promise<DelegationOutcome> {
  try {
    const starting = startChild(TASK_WORKFLOW_NAME, {
      workflowId: workflowIdFor(res.childTaskId),
      taskQueue: AGENT_RUNTIME_QUEUE,
      parentClosePolicy: ParentClosePolicy.REQUEST_CANCEL,
      workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      args: [res.childInput],
    });
    onStart(starting);
    const child = await starting;
    await child.result();
    return 'completed';
  } catch (error) {
    if (error instanceof TemporalFailure) return 'failed';
    if (kind === 'spawn' && !isCancellation(error)) return 'failed';
    throw error;
  }
}

/** Run one child in its own cancellable scope (childScope). A sub-agent's is a child of the current
 * one, so it is cancelled with the parent; a delegate's is cancelled by cancelDelegates. */
function startRun(prepared: Prepared): ChildRun {
  const { scope, shielded } = childScope(prepared.kind);
  const run: ChildRun = { prepared, scope, shielded, done: Promise.resolve() };
  run.done = scope
    .run(() =>
      childOutcome(prepared, (started) => {
        run.started = started;
      }),
    )
    .then((outcome) => {
      run.outcome = outcome;
    });
  return run;
}

function framed(
  toolUseId: string,
  out: { content: string; isError: boolean; taint?: string[]; origin?: OriginEntry[] },
): ToolResultModelBlock {
  const taint = out.taint === undefined || out.taint.length === 0 ? {} : { taint: out.taint };
  const { content, isError } = out;
  const origin = out.origin === undefined ? {} : { origin: out.origin };
  return { type: 'tool_result', toolUseId, content, isError, ...taint, ...origin };
}

function collectFailed(toolUseId: string): ToolResultModelBlock {
  const content = SUB_AGENT_COLLECT_FAILED_TEXT;
  return { type: 'tool_result', toolUseId, content, isError: true };
}

async function collectSpawn(
  input: TaskWorkflowInput,
  { call, res }: Extract<Prepared, { kind: 'spawn' }>,
  outcome: DelegationOutcome,
  acts: DelegationActivities,
): Promise<ToolResultModelBlock> {
  try {
    const out = await acts.collectSubAgentResult({
      userId: input.userId,
      taskId: input.taskId,
      parentAgentId: input.ownerAgentId,
      subAgentId: res.subAgentId,
      childTaskId: res.childTaskId,
      name: res.name,
      outcome,
    });
    return framed(call.toolUseId, out);
  } catch (error) {
    if (isCancellation(error)) throw error;
    return collectFailed(call.toolUseId);
  }
}

async function collect(
  input: TaskWorkflowInput,
  prepared: Prepared,
  outcome: DelegationOutcome,
  acts: DelegationActivities,
): Promise<ToolResultModelBlock> {
  if (prepared.kind === 'spawn') return collectSpawn(input, prepared, outcome, acts);
  const { call, res } = prepared;
  const out = await acts.collectDelegationResult({
    userId: input.userId,
    taskId: input.taskId,
    threadId: input.threadId,
    senderAgentId: input.ownerAgentId,
    messageId: res.messageId,
    childTaskId: res.childTaskId,
    recipientAgentId: res.recipientAgentId,
    outcome,
  });
  return framed(call.toolUseId, out);
}

/**
 * Collect a spawned child as soon as its own run ends, so its row stops counting as running and
 * its desktop hold is released while its siblings still work. A delegation is not collected here
 * (undefined): it keeps its place after the whole wait. Never rejects: a cancellation is kept as
 * `error` for the fan-in to rethrow, so a cancelled parent leaves no unhandled rejection.
 */
function collectWhenDone(
  input: TaskWorkflowInput,
  run: ChildRun,
  acts: DelegationActivities,
): Promise<Collected> | undefined {
  const { prepared } = run;
  if (prepared.kind !== 'spawn') return undefined;
  return run.done
    .then(() => {
      const outcome = run.timedOut === true ? 'timed_out' : (run.outcome ?? 'failed');
      return collectSpawn(input, prepared, outcome, acts);
    })
    .then(
      (block) => ({ block }),
      (error: unknown) => ({ error }),
    );
}

/** The tool result of a spawn collected on its own; a cancellation of its collection is rethrown. */
async function earlyResult(collected: Promise<Collected>): Promise<ToolResultModelBlock> {
  const out = await collected;
  if ('error' in out) throw out.error;
  return out.block;
}

/**
 * Fan out: start every child, wait for all of them (bounded), one result per child in call
 * order. Each spawn is collected when its own run ends; delegations after the whole wait. The
 * round's sub-agent branches are then merged (mergeRound). A coordinator cancelled meanwhile
 * cancels its delegates before this throws.
 */
async function fanIn(
  input: TaskWorkflowInput,
  prepared: Prepared[],
  deps: DelegationDeps,
): Promise<ToolResultModelBlock[]> {
  const runs = prepared.map(startRun);
  try {
    return await waitAndCollect(input, runs, deps);
  } catch (error) {
    if (CancellationScope.current().consideredCancelled) await cancelDelegates(runs, deps);
    throw error;
  }
}

/** Wait for the started children and collect their results. */
async function waitAndCollect(
  input: TaskWorkflowInput,
  runs: ChildRun[],
  deps: DelegationDeps,
): Promise<ToolResultModelBlock[]> {
  const early = runs.map((run) => collectWhenDone(input, run, deps.acts));
  await deps.setTaskStatus('awaiting_delegations');
  const outcomes = await awaitRuns(input, runs, DEFAULT_DELEGATION_LIMITS.waitMs, deps.acts);
  await deps.setTaskStatus('running');
  const blocks = await Promise.all(
    runs.map((run, i) => {
      const collected = early[i];
      if (collected !== undefined) return earlyResult(collected);
      return collect(input, run.prepared, outcomes[i] ?? 'failed', deps.acts);
    }),
  );
  return mergeRound(
    input,
    runs.map((run) => run.prepared),
    blocks,
  );
}

/**
 * Run a delegations step: its agent messages and approvals first (as agent_messages), then every
 * delegate_task and spawn_subagent call as a child task workflow, while plan-run calls run the
 * plan-run activity beside them (runPlanRuns); all results come back in one resume.
 * @param input - the coordinator's task input.
 * @param base - the coordinator's step input.
 * @param step - the suspended delegations step.
 * @param deps - activities and waits of the task workflow.
 * @returns the step state to resume with, carrying one tool_result per message, delegate and spawn call.
 */
export async function runDelegations(
  input: TaskWorkflowInput,
  base: RunAgentStepInput,
  step: DelegationsStep,
  deps: DelegationDeps,
): Promise<StepState> {
  const { messageCalls: calls, approvalIds, state: stepState } = step;
  const state = await deps.runMessages({
    kind: 'agent_messages',
    calls,
    approvalIds,
    state: stepState,
  });
  const { planRuns, spawns } = splitPlanRuns(step.spawnCalls ?? []);
  const completed = [...(state.completed ?? [])];
  const spawnStep = { ...step, spawnCalls: spawns };
  const started = await prepareAll(input, base, spawnStep, deps, completed);
  const [fanned, ran] = await fanBeside(
    started.length > 0 ? fanIn(input, started, deps) : Promise.resolve([]),
    runPlanRuns(input, planRuns),
  );
  completed.push(...fanned, ...ran);
  return { ...state, completed };
}
