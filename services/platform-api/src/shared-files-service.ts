import { SHARED_BUCKET, createPool, createS3Store } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import { DEFAULT_SHARED_QUOTA_BYTES } from './shared-files.js';
import type { SharedFilesService } from './shared-files.js';

export const SHARED_FILES_ROLE = 'platform_api_files';

export interface SharedFilesSettings {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  region?: string | undefined;
  bucket?: string | undefined;
  quotaBytes?: number | undefined;
  requestTimeoutMs?: number | undefined;
}

export function buildSharedFilesService(
  databaseUrl: string,
  settings: SharedFilesSettings,
  logger?: Logger,
): SharedFilesService {
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c role=${SHARED_FILES_ROLE}`);
  const pool = createPool(url.toString());
  const store = createS3Store({
    endpoint: settings.endpoint,
    bucket: settings.bucket ?? SHARED_BUCKET,
    accessKey: settings.accessKey,
    secretKey: settings.secretKey,
    region: settings.region,
    requestTimeoutMs: settings.requestTimeoutMs,
  });
  const onOrphan = (key: string, err: unknown): void =>
    logger?.warn({ event: 'shared_files.orphaned_object', key, err: String(err) }, 'orphan');
  return {
    pool,
    store,
    quotaBytes: settings.quotaBytes ?? DEFAULT_SHARED_QUOTA_BYTES,
    onOrphan,
  };
}
