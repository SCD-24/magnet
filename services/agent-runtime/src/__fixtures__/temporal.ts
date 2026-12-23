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

export const localServerEnabled = process.env['TEMPORAL_LOCAL_SERVER'] === '1';

export interface LocalServerOptions {
  server: {
    executable:
      { type: 'existing-path'; path: string } | { type: 'cached-download'; downloadDir?: string };
  };
}

export function localServerOptions(): LocalServerOptions {
  const path = process.env['TEMPORAL_CLI_PATH'];
  if (path) return { server: { executable: { type: 'existing-path', path } } };
  const downloadDir = process.env['TEMPORAL_TEST_SERVER_DIR'];
  return {
    server: {
      executable: { type: 'cached-download', ...(downloadDir ? { downloadDir } : {}) },
    },
  };
}
