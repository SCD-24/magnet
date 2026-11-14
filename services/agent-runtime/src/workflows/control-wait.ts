import {
  condition,
  defineSignal,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
} from '@temporalio/workflow';
import {
  AGENT_RUNTIME_QUEUE,
  CONTROL_RELEASED_SIGNAL,
  CONTROL_WAIT_MS,
  CONTROL_WAIT_TOTAL_MS,
} from '@magnet/runtime-contracts';
import type {
  ControlReleasedSignal,
  ControlWaitResult,
  RuntimeActivities,
  StepState,
  TaskWorkflowInput,
} from '@magnet/runtime-contracts';

const controlReleased = defineSignal<[ControlReleasedSignal]>(CONTROL_RELEASED_SIGNAL);

/**
 * Gate: the control wait re-arms until the user hands control back (up to CONTROL_WAIT_TOTAL_MS),
 * reports how it ended in the resumed state's `controlWait`, and no longer uses a step round.
 * Workflows from before it replay the single CONTROL_WAIT_MS wait and the old round counting.
 */
export const CONTROL_WAIT_REARM_PATCH = 'task-control-wait-rearm-v1';

const RUNTIME_MAX_ATTEMPTS = 5;

// Same options as the task workflow's runtime activities.
type ControlActivities = Pick<RuntimeActivities, 'setTaskStatus'> &
  Pick<Required<RuntimeActivities>, 'readControlHolder'>;
const runtime = proxyActivities<ControlActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: RUNTIME_MAX_ATTEMPTS },
});

type ReadControlHolder = Required<RuntimeActivities>['readControlHolder'];
/** What readControlHolder answers. */
export type ControlHolder = Awaited<ReturnType<ReadControlHolder>>;

/** Hand-backs of the computer by the user for one workflow run. */
export interface ControlWaiter {
  /** Forget earlier hand-backs; call right before a step that may be refused while the user drives. */
  reset(): void;
  /**
   * Resolves when the user hands the computer back, or after CONTROL_WAIT_MS (whichever is first).
   * @returns true when the hand-back arrived, false on the timeout.
   */
  waitForRelease(): Promise<boolean>;
}

/**
 * Install the controlReleased signal handler. Call at workflow start so early signals are not
 * lost. A signal sent between the refused action and the wait is kept, because the flag is only
 * cleared by `reset` before the step runs.
 * @returns a waiter over the hand-back flag.
 */
export function installControlHandler(): ControlWaiter {
  let released = false;
  setHandler(controlReleased, () => {
    released = true;
  });
  return {
    reset() {
      released = false;
    },
    waitForRelease() {
      return condition(() => released, CONTROL_WAIT_MS);
    },
  };
}

/** How one timed-out slice ends: a verdict, or `again` to wait another slice. */
export type SliceVerdict = ControlWaitResult | 'again';

/**
 * Decide after a slice ran out without a hand-back. The agent holding the lock means control is
 * back; no computer-runtime client cannot learn more, so it is held after the first slice; a user
 * hold or a failed read waits again until CONTROL_WAIT_TOTAL_MS is used up.
 * @param holder - the lock holder read after the slice.
 * @param waitedMs - total time waited so far, this slice included.
 * @returns the verdict.
 */
export function sliceVerdict(holder: ControlHolder, waitedMs: number): SliceVerdict {
  if (holder.holder === 'agent') return 'released';
  if (holder.holder === 'unknown' && holder.clientAbsent) return 'held';
  return waitedMs >= CONTROL_WAIT_TOTAL_MS ? 'held' : 'again';
}

/** How a control wait ended, and whether it waited at all (false: ended at the entry read). */
export interface ControlWait {
  ended: ControlWaitResult;
  waited: boolean;
}

/**
 * Wait in CONTROL_WAIT_MS slices until the user hands control back or the total wait is used up.
 * Earlier hand-backs are forgotten first: the entry read covers them, the signal later ones. A
 * lock already back with the agent on entry ends the wait at once without waiting.
 * @param control - the hand-back waiter.
 * @param read - reads the current lock holder; never throws.
 * @returns how the wait ended and whether it waited.
 */
export async function waitControlSlices(
  control: ControlWaiter,
  read: () => Promise<ControlHolder>,
): Promise<ControlWait> {
  control.reset();
  if ((await read()).holder === 'agent') return { ended: 'released', waited: false };
  let waitedMs = 0;
  for (;;) {
    const signalled = await control.waitForRelease();
    waitedMs += CONTROL_WAIT_MS;
    const verdict = signalled ? 'released' : sliceVerdict(await read(), waitedMs);
    if (verdict !== 'again') return { ended: verdict, waited: true };
  }
}

/** Whether the state still parks a computer call refused while the user held control. */
export function parksControlCall(state: StepState): boolean {
  return state.pending.some((p) => p.awaitControl === true);
}

/**
 * readControlHolder on the agent-runtime queue. Only reached behind CONTROL_WAIT_REARM_PATCH. An
 * activity that still failed after its retries counts as a failed read; a cancel is passed on.
 * @param ids - the task's user and agent.
 * @returns the current lock holder.
 */
export function readControlHolder(ids: {
  userId: string;
  agentId: string;
}): Promise<ControlHolder> {
  return runtime.readControlHolder(ids).catch((error: unknown) => {
    if (isCancellation(error)) throw error;
    return { holder: 'unknown', clientAbsent: false } as const;
  });
}

/**
 * Wait for the user to hand the computer back; attended or not, a hold never fails the task.
 * @returns how the wait ended; undefined for workflows from before CONTROL_WAIT_REARM_PATCH.
 */
async function awaitControl(
  input: TaskWorkflowInput,
  control: ControlWaiter,
): Promise<ControlWait | undefined> {
  const { taskId, userId, ownerAgentId } = input;
  await runtime.setTaskStatus({ userId, taskId, status: 'awaiting_control' });
  let ended: ControlWait | undefined;
  if (patched(CONTROL_WAIT_REARM_PATCH)) {
    const read = () => readControlHolder({ userId, agentId: ownerAgentId });
    ended = await waitControlSlices(control, read);
  } else {
    await control.waitForRelease();
  }
  await runtime.setTaskStatus({ userId, taskId, status: 'running' });
  return ended;
}

/** The state to resume a suspended step with, and whether its suspension used a step round. */
export interface Resumed {
  state: StepState;
  usesRound: boolean;
}

/**
 * Wait out a control suspension. Before CONTROL_WAIT_REARM_PATCH it always used a step round;
 * behind it only a wait that ended at the entry read does (a stale lock cannot loop forever),
 * while one that really waited on the user uses none.
 * @param input - the task.
 * @param control - the hand-back waiter.
 * @param state - the suspended step's state.
 * @returns the state to resume with (carrying `controlWait` behind the patch) and its round use.
 */
export async function resumeAfterControl(
  input: TaskWorkflowInput,
  control: ControlWaiter,
  state: StepState,
): Promise<Resumed> {
  const wait = await awaitControl(input, control);
  if (wait === undefined) return { state, usesRound: true };
  return { state: { ...state, controlWait: wait.ended }, usesRound: !wait.waited };
}

/**
 * After any other suspension was waited out: a state that still parks a computer call waits for
 * control too, before it resumes (behind CONTROL_WAIT_REARM_PATCH; before it, it resumed as it
 * was). Such a suspension uses one step round; the control wait adds none.
 * @param input - the task.
 * @param control - the hand-back waiter.
 * @param resuming - the state about to be resumed, once that wait ends; all its fields survive.
 * @returns the state to resume with, using one step round.
 */
export async function resumeParkedControl(
  input: TaskWorkflowInput,
  control: ControlWaiter,
  resuming: Promise<StepState>,
): Promise<Resumed> {
  const state = await resuming;
  if (!parksControlCall(state) || !patched(CONTROL_WAIT_REARM_PATCH)) {
    return { state, usesRound: true };
  }
  return { state: (await resumeAfterControl(input, control, state)).state, usesRound: true };
}
