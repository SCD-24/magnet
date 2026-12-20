import { useState } from 'react';
import { gateErrorText, isUnauthorized, needsStepUp, STEP_UP_TEXT } from './gateErrors';

type Verify = (() => void) | undefined;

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
