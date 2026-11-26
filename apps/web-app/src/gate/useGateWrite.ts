import { useState } from 'react';
import { gateErrorText, isUnauthorized, needsStepUp, STEP_UP_TEXT } from './gateErrors';

type Verify = (() => void) | undefined;

/** The sentence and the pending step-up, and how a failure sets them. */
function useWriteState(onUnauthorized: () => void, initial: string) {
  const [message, setMessage] = useState(initial);
  const [verify, setVerify] = useState<Verify>(undefined);
  const fail = (error: unknown, onVerify: Verify): void => {
    if (isUnauthorized(error)) return onUnauthorized();
    const stepUp = needsStepUp(error);
    setMessage(stepUp ? STEP_UP_TEXT : gateErrorText(error));
    if (stepUp && onVerify) setVerify(() => onVerify);
  };
  return { message, setMessage, verify, setVerify, fail };
}

/**
 * Runs a settings write and keeps the sentence that reports it. A write the backend refuses with
 * `step_up_required` keeps the `onVerify` it was given, so the section can offer the step-up.
 * @param reload - reads the lists again after a write that worked.
 * @param onUnauthorized - told when the session is gone.
 * @param initial - the first sentence, such as the one back from a step-up.
 * @returns the sentence, `run` (resolves to whether the write worked) and the pending `verify`.
 */
export function useGateWrite(
  reload: () => Promise<void>,
  onUnauthorized: () => void,
  initial = '',
) {
  const state = useWriteState(onUnauthorized, initial);
  const run = async (call: () => Promise<unknown>, done: string, onVerify?: () => void) => {
    state.setMessage('');
    state.setVerify(undefined);
    try {
      await call();
    } catch (error) {
      state.fail(error, onVerify);
      return false;
    }
    state.setMessage(done);
    await reload().catch(() => undefined);
    return true;
  };
  return { message: state.message, run, verify: state.verify };
}
