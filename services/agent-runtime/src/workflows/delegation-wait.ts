import {
  CancellationScope,
  ParentClosePolicy,
  TemporalFailure,
  WorkflowIdReusePolicy,
  isCancellation,
  patched,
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
import { mergeRound, readyBatch, readyChild } from './delegation-workspace.js';

export const PARALLEL_PREPARE_PATCH = 'delegation-parallel-prepare-v1';

export const APPROVAL_NOT_GRANTED_TEXT =
  'approval not granted in time; nothing ran. Do not repeat the call: tell the user what is waiting and continue with what you can do.';
export const SUB_AGENT_COLLECT_FAILED_TEXT = 'the sub-agent result could not be collected';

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

export interface DelegationDeps {
  acts: DelegationActivities;
  setTaskStatus(status: string): Promise<void>;
  runMessages(step: MessagesStep): Promise<StepState>;
  waitApprovals(ids: string[]): Promise<void>;
  onSpawn?(): void;
  toldCancel(): boolean;
}

type AnyCall = { kind: 'delegate'; call: DelegateCall } | { kind: 'spawn'; call: SpawnCall };

export type Prepared =
  | { kind: 'delegate'; call: DelegateCall; res: Delegated }
  | { kind: 'spawn'; call: SpawnCall; res: Started };

type PrepareResult = PrepareDelegationResult | PrepareSubAgentResult;

type Collected = { block: ToolResultModelBlock } | { error: unknown };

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
    ...(entry.call.review === undefined ? {} : { review: entry.call.review }),
  });
}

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

function callsOf(step: DelegationsStep): AnyCall[] {
  return [
    ...step.calls.map((call): AnyCall => ({ kind: 'delegate', call })),
    ...(step.spawnCalls ?? []).map((call): AnyCall => ({ kind: 'spawn', call })),
  ];
}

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

async function allSettledOrThrow<T>(promises: Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(promises);
  const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  const first = rejected.find((r) => isCancellation(r.reason)) ?? rejected[0];
  if (first !== undefined) throw first.reason;
  return settled.map((r) => (r as PromiseFulfilledResult<T>).value);
}

async function prepareBatch(
  input: TaskWorkflowInput,
  base: RunAgentStepInput,
  entries: readonly AnyCall[],
  acts: DelegationActivities,
  parallel: boolean,
): Promise<PrepareResult[]> {
  if (!parallel || entries.length <= 1) {
    const out: PrepareResult[] = [];
    for (const entry of entries) out.push(await prepareReady(input, base, entry, acts));
    return out;
  }
  const initial = await allSettledOrThrow(
    entries.map((entry) => prepareOne(input, base, entry, acts)),
  );
  return readyBatch(
    input,
    entries.map((entry, i) => ({ entry, res: initial[i] as PrepareResult })),
    acts,
  );
}

function collectAsked(
  entries: readonly AnyCall[],
  results: readonly PrepareResult[],
  out: { started: Prepared[]; completed: ToolResultModelBlock[] },
): { entry: AnyCall; approvalId: string }[] {
  const asked: { entry: AnyCall; approvalId: string }[] = [];
  entries.forEach((entry, i) => {
    const res = results[i] as PrepareResult;
    if (res.status === 'awaiting_approval') asked.push({ entry, approvalId: res.approvalId });
    else settleCall(out, entry, res);
  });
  return asked;
}

async function prepareAll(
  input: TaskWorkflowInput,
  base: RunAgentStepInput,
  step: DelegationsStep,
  deps: DelegationDeps,
  completed: ToolResultModelBlock[],
): Promise<Prepared[]> {
  const out = { started: [] as Prepared[], completed };
  const entries = callsOf(step);
  if (entries.some((e) => e.kind === 'spawn')) deps.onSpawn?.();
  const parallel = entries.length > 1 && patched(PARALLEL_PREPARE_PATCH);
  const first = await prepareBatch(input, base, entries, deps.acts, parallel);
  const asked = collectAsked(entries, first, out);
  if (asked.length === 0) return out.started;
  await deps.waitApprovals(asked.map((a) => a.approvalId));
  const retryEntries = asked.map((a) => a.entry);
  const retried = await prepareBatch(input, base, retryEntries, deps.acts, parallel);
  asked.forEach(({ entry }, i) => settleCall(out, entry, retried[i] as PrepareResult));
  return out.started;
}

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

async function earlyResult(collected: Promise<Collected>): Promise<ToolResultModelBlock> {
  const out = await collected;
  if ('error' in out) throw out.error;
  return out.block;
}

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
