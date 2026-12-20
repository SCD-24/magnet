export const SERVER_TIMEOUT_MS = 120_000;

export const temporalEnabled = Boolean(process.env['TEMPORAL_TEST_SERVER']);

export interface TimeSkippingOptions {
  server: { executable: { type: 'cached-download'; downloadDir: string } };
}

export function timeSkippingOptions(): TimeSkippingOptions | undefined {
  const dir = process.env['TEMPORAL_TEST_SERVER_DIR'];
  if (!dir) return undefined;
  return { server: { executable: { type: 'cached-download', downloadDir: dir } } };
}
