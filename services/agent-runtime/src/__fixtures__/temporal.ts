/** Timeout for starting and tearing down the Temporal test server, in milliseconds. */
export const SERVER_TIMEOUT_MS = 120_000;

/** True when the Temporal time-skipping workflow tests should run (CI sets TEMPORAL_TEST_SERVER). */
export const temporalEnabled = Boolean(process.env['TEMPORAL_TEST_SERVER']);

/** Options for `TestWorkflowEnvironment.createTimeSkipping`. */
export interface TimeSkippingOptions {
  server: { executable: { type: 'cached-download'; downloadDir: string } };
}

/**
 * Time-skipping server options that reuse a cached binary directory.
 * @returns options pointing at TEMPORAL_TEST_SERVER_DIR, or undefined to use the SDK default.
 */
export function timeSkippingOptions(): TimeSkippingOptions | undefined {
  const dir = process.env['TEMPORAL_TEST_SERVER_DIR'];
  if (!dir) return undefined;
  return { server: { executable: { type: 'cached-download', downloadDir: dir } } };
}
