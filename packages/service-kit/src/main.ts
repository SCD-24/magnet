import { pathToFileURL } from 'node:url';

/**
 * Run `start` only when the module at `metaUrl` is the process entrypoint, and shut the
 * returned server down on SIGTERM/SIGINT.
 * @param metaUrl - the caller's `import.meta.url`.
 * @param start - starts the service and returns a handle with `close`.
 */
export async function runAsMain(
  metaUrl: string,
  start: () => Promise<{ close(): Promise<void> }>,
): Promise<void> {
  const entry = process.argv[1];
  if (entry !== undefined && metaUrl === pathToFileURL(entry).href) {
    const server = await start();
    const shutdown = (): void => {
      void server.close().then(() => process.exit(0));
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  }
}

/**
 * Build a `.catch` handler that closes the health server, then ends the pool, then rethrows.
 * @param health - health server to close.
 * @param pool - database pool to end.
 * @returns a handler that always rejects with the original error.
 */
export function cleanupThenThrow(
  health: { close(): Promise<void> },
  pool: { end(): Promise<void> },
): (err: unknown) => Promise<never> {
  return async (err) => {
    await health.close();
    await pool.end();
    throw err;
  };
}
