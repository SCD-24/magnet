import {
  CancellationScope,
  ParentClosePolicy,
  TemporalFailure,
  WorkflowIdReusePolicy,
  condition,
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
  PrepareDelegationResult,
  RunAgentStepInput,
  RuntimeActivities,
  StepResult,
  StepState,
  TaskWorkflowInput,
  ToolResultModelBlock,
} from '@magnet/runtime-contracts';

/** Tool result text of a call whose approval was not granted before the wait ran out. */
export const APPROVAL_NOT_GRANTED_TEXT = 'approval not granted in time';

/** The delegation activities, required once a step actually delegates. */
export type DelegationActivities = Required<
  Pick<RuntimeActivities, 'prepareDelegation' | 'collectDelegationResult'>
>;

type MessagesStep = Extract<StepResult, { kind: 'agent_messages' }>;
type DelegationsStep = Extract<StepResult, { kind: 'delegations' }>;
type Delegated = Extract<PrepareDelegationResult, { status: 'delegated' }>;

/** What runDelegations needs from the task workflow. */
export interface DelegationDeps {
  acts: DelegationActivities;
  setTaskStatus(status: string): Promise<void>;
  /** Run a round's agent messages and approvals exactly as an agent_messages step. */
  runMessages(step: MessagesStep): Promise<StepState>;
  /** Count, deliver and wait out approvals (as for an awaiting_approval step). */
  waitApprovals(ids: string[]): Promise<void>;
}

interface Prepared {
  call: DelegateCall;
  res: Delegated;
}

interface ChildRun {
  prepared: Prepared;
  scope: CancellationScope;
  done: Promise<void>;
  outcome?: DelegationOutcome;
}

function prepareOne(
  input: TaskWorkflowInput,
  base: RunAgentStepInput,
  call: DelegateCall,
  acts: DelegationActivities,
): Promise<PrepareDelegationResult> {
  return acts.prepareDelegation({
    userId: input.userId,
    taskId: input.taskId,
    threadId: input.threadId,
    senderAgentId: input.ownerAgentId,
    definitionVersion: base.definitionVersion,
    requestId: call.requestId,
    input: call.input,
    ...(call.taint === undefined ? {} : { taint: call.taint }),
    ...(call.origin === undefined ? {} : { origin: call.origin }),
  });
}

function refusal(call: DelegateCall, res: PrepareDelegationResult): ToolResultModelBlock {
  const content = res.status === 'rejected' ? res.error : APPROVAL_NOT_GRANTED_TEXT;
  return { type: 'tool_result', toolUseId: call.toolUseId, content, isError: true };
}

/**
 * Prepare every delegation. A call the Guard ASKs about waits for its approval, then is retried
 * once under the same request id; refused calls get their error tool result in `completed`.
 * @returns the delegations to start as child workflows.
 */
async function prepareAll(
  input: TaskWorkflowInput,
  base: RunAgentStepInput,
  step: DelegationsStep,
  deps: DelegationDeps,
  completed: ToolResultModelBlock[],
): Promise<Prepared[]> {
  const delegated: Prepared[] = [];
  const asked: { call: DelegateCall; approvalId: string }[] = [];
  const settle = (call: DelegateCall, res: PrepareDelegationResult): void => {
    if (res.status === 'delegated') delegated.push({ call, res });
    else completed.push(refusal(call, res));
  };
  for (const call of step.calls) {
    const res = await prepareOne(input, base, call, deps.acts);
    if (res.status === 'awaiting_approval') asked.push({ call, approvalId: res.approvalId });
    else settle(call, res);
  }
  if (asked.length > 0) await deps.waitApprovals(asked.map((a) => a.approvalId));
  for (const { call } of asked) settle(call, await prepareOne(input, base, call, deps.acts));
  return delegated;
}

/** Start the child task workflow and wait for it; a Temporal failure means it did not finish. */
async function childOutcome(res: Delegated): Promise<DelegationOutcome> {
  try {
    const child = await startChild(TASK_WORKFLOW_NAME, {
      workflowId: workflowIdFor(res.childTaskId),
      taskQueue: AGENT_RUNTIME_QUEUE,
      parentClosePolicy: ParentClosePolicy.REQUEST_CANCEL,
      workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      args: [res.childInput],
    });
    await child.result();
    return 'completed';
  } catch (error) {
    if (error instanceof TemporalFailure) return 'failed';
    throw error;
  }
}

/** Run one child in its own cancellable scope (a child of the current one, so it is cancelled
 * with the parent). */
function startRun(prepared: Prepared): ChildRun {
  const scope = new CancellationScope({ cancellable: true });
  const run: ChildRun = { prepared, scope, done: Promise.resolve() };
  run.done = scope
    .run(() => childOutcome(prepared.res))
    .then((outcome) => {
      run.outcome = outcome;
    });
  return run;
}

/**
 * Wait for every child or the delegation wait limit; children still running then are cancelled
 * (and awaited) and count as timed out.
 */
async function awaitRuns(runs: ChildRun[], waitMs: number): Promise<DelegationOutcome[]> {
  const finished = await condition(() => runs.every((r) => r.outcome !== undefined), waitMs);
  const late = finished ? [] : runs.filter((r) => r.outcome === undefined);
  for (const run of late) run.scope.cancel();
  await Promise.all(late.map((r) => r.done));
  return runs.map((r) => (late.includes(r) ? 'timed_out' : (r.outcome ?? 'failed')));
}

async function collect(
  input: TaskWorkflowInput,
  { call, res }: Prepared,
  outcome: DelegationOutcome,
  acts: DelegationActivities,
): Promise<ToolResultModelBlock> {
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
  const taint = out.taint === undefined || out.taint.length === 0 ? {} : { taint: out.taint };
  const { content, isError } = out;
  const origin = out.origin === undefined ? {} : { origin: out.origin };
  return { type: 'tool_result', toolUseId: call.toolUseId, content, isError, ...taint, ...origin };
}

/** Fan out: start every child, wait for all of them (bounded), collect one result per child. */
async function fanIn(
  input: TaskWorkflowInput,
  prepared: Prepared[],
  deps: DelegationDeps,
): Promise<ToolResultModelBlock[]> {
  const runs = prepared.map(startRun);
  await deps.setTaskStatus('awaiting_delegations');
  const outcomes = await awaitRuns(runs, DEFAULT_DELEGATION_LIMITS.waitMs);
  await deps.setTaskStatus('running');
  return Promise.all(
    runs.map((run, i) => collect(input, run.prepared, outcomes[i] ?? 'failed', deps.acts)),
  );
}

/**
 * Run a delegations step: its agent messages and approvals first (as agent_messages), then every
 * delegate_task call as a child task workflow; all results come back in one resume.
 * @param input - the coordinator's task input.
 * @param base - the coordinator's step input.
 * @param step - the suspended delegations step.
 * @param deps - activities and waits of the task workflow.
 * @returns the step state to resume with, carrying one tool_result per message and delegate call.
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
  const completed = [...(state.completed ?? [])];
  const delegated = await prepareAll(input, base, step, deps, completed);
  if (delegated.length > 0) completed.push(...(await fanIn(input, delegated, deps)));
  return { ...state, completed };
}
