export const S3_KEYS = ['ENDPOINT', 'ACCESS_KEY', 'SECRET_KEY'].map((k) => `SHARED_FILES_S3_${k}`);

export const WORKER_S3_USER = 'magnet-agent-worker';

export function realStoreEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const endpoint = env['SHARED_FILES_S3_ENDPOINT'] ?? '';
  const secret = env['MINIO_AGENT_WORKER_PASSWORD'] ?? '';
  if (endpoint === '') return {};
  if (secret === '') {
    throw new Error('MINIO_AGENT_WORKER_PASSWORD is required to start the worker on a real store');
  }
  return {
    SHARED_FILES_S3_ENDPOINT: endpoint,
    SHARED_FILES_S3_ACCESS_KEY: WORKER_S3_USER,
    SHARED_FILES_S3_SECRET_KEY: secret,
  };
}
