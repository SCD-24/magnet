export async function forEachConcurrently<T>(
  items: readonly T[],
  task: (item: T) => Promise<void>,
): Promise<void> {
  const results = await Promise.allSettled(items.map((item) => task(item)));
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason as unknown;
  }
}
