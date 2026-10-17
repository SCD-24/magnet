import { condition, defineSignal, setHandler } from '@temporalio/workflow';
import { CONTROL_RELEASED_SIGNAL, CONTROL_WAIT_MS } from '@magnet/runtime-contracts';
import type { ControlReleasedSignal } from '@magnet/runtime-contracts';

const controlReleased = defineSignal<[ControlReleasedSignal]>(CONTROL_RELEASED_SIGNAL);

/** Hand-backs of the computer by the user for one workflow run. */
export interface ControlWaiter {
  /** Forget earlier hand-backs; call right before a step that may be refused while the user drives. */
  reset(): void;
  /** Resolves when the user hands the computer back, or after CONTROL_WAIT_MS (whichever is first). */
  waitForRelease(): Promise<void>;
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
    async waitForRelease() {
      await condition(() => released, CONTROL_WAIT_MS);
    },
  };
}
