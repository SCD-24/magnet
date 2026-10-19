/**
 * Run `task` for every item at the same time, in order of start, and wait for all of them.
 * One failing item never stops the others: every item runs to its end, then the first failure (in
 * item order) is rethrown so the caller's retry re-runs the batch (each task is idempotent).
 * @param items - what to run for.
 * @param task - the work for one item.
 */
export async function forEachConcurrently<T>(
  items: readonly T[],
  task: (item: T) => Promise<void>,
): Promise<void> {
  const results = await Promise.allSettled(items.map((item) => task(item)));
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason as unknown;
  }
}
