import { useState } from 'react';
import { gateErrorText, isUnauthorized } from './gateErrors';

/**
 * Runs a settings write and keeps the sentence that reports it.
 * @param reload - reads the lists again after a write that worked.
 * @param onUnauthorized - told when the session is gone.
 * @returns the sentence, and `run`, which resolves to whether the write worked.
 */
export function useGateWrite(reload: () => Promise<void>, onUnauthorized: () => void) {
  const [message, setMessage] = useState('');
  const run = async (call: () => Promise<unknown>, done: string): Promise<boolean> => {
    setMessage('');
    try {
      await call();
      setMessage(done);
      await reload().catch(() => undefined);
      return true;
    } catch (error) {
      if (isUnauthorized(error)) onUnauthorized();
      else setMessage(gateErrorText(error));
      return false;
    }
  };
  return { message, run };
}
