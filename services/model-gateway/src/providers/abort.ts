/**
 * Call `abort` once when `signal` fires (the caller cancelled the request), so the upstream
 * stream or fetch stops and no more tokens are spent. Call the returned function when the call
 * has ended, so a later abort does nothing and the listener does not outlive the call.
 * @param signal - the request's abort signal; undefined never aborts.
 * @param abort - aborts the upstream call (SDK `stream.abort()`).
 * @returns a function that removes the listener.
 */
export function abortOnSignal(signal: AbortSignal | undefined, abort: () => void): () => void {
  if (signal === undefined) return () => undefined;
  if (signal.aborted) {
    abort();
    return () => undefined;
  }
  signal.addEventListener('abort', abort, { once: true });
  return () => signal.removeEventListener('abort', abort);
}
