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

export const CONTROL_WAIT_REARM_PATCH = 'task-control-wait-rearm-v1';

const RUNTIME_MAX_ATTEMPTS = 5;

type ControlActivities = Pick<RuntimeActivities, 'setTaskStatus'> &
  Pick<Required<RuntimeActivities>, 'readControlHolder'>;
const runtime = proxyActivities<ControlActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: RUNTIME_MAX_ATTEMPTS },
});

type ReadControlHolder = Required<RuntimeActivities>['readControlHolder'];
export type ControlHolder = Awaited<ReturnType<ReadControlHolder>>;

export interface ControlWaiter {
  reset(): void;
  waitForRelease(): Promise<boolean>;
}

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

export type SliceVerdict = ControlWaitResult | 'again';

export function sliceVerdict(holder: ControlHolder, waitedMs: number): SliceVerdict {
  if (holder.holder === 'agent') return 'released';
  if (holder.holder === 'unknown' && holder.clientAbsent) return 'held';
  return waitedMs >= CONTROL_WAIT_TOTAL_MS ? 'held' : 'again';
}

export interface ControlWait {
  ended: ControlWaitResult;
  waited: boolean;
}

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

export function parksControlCall(state: StepState): boolean {
  return state.pending.some((p) => p.awaitControl === true);
}

export function readControlHolder(ids: {
  userId: string;
  agentId: string;
}): Promise<ControlHolder> {
  return runtime.readControlHolder(ids).catch((error: unknown) => {
    if (isCancellation(error)) throw error;
    return { holder: 'unknown', clientAbsent: false } as const;
  });
}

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

export interface Resumed {
  state: StepState;
  usesRound: boolean;
}

export async function resumeAfterControl(
  input: TaskWorkflowInput,
  control: ControlWaiter,
  state: StepState,
): Promise<Resumed> {
  const wait = await awaitControl(input, control);
  if (wait === undefined) return { state, usesRound: true };
  return { state: { ...state, controlWait: wait.ended }, usesRound: !wait.waited };
}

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
