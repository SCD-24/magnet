import { pathToFileURL } from 'node:url';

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
