import { SHARED_BUCKET, createPool, createS3Store } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import { DEFAULT_SHARED_QUOTA_BYTES } from './shared-files.js';
import type { SharedFilesService } from './shared-files.js';

/**
 * Role every connection of the shared-files pool assumes (set at connection startup, so a login
 * role that may not assume it fails to connect instead of silently writing as itself).
 */
export const SHARED_FILES_ROLE = 'platform_api_files';

/** Object store and quota settings of the shared folder (all from the environment). */
export interface SharedFilesSettings {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  region?: string | undefined;
  /** Bucket holding the shared folder bytes (default SHARED_BUCKET). */
  bucket?: string | undefined;
  quotaBytes?: number | undefined;
  /** Object-store request timeout in ms (default 30 s). */
  requestTimeoutMs?: number | undefined;
}

/**
 * Build the shared-files service: a dedicated pool whose connections run as `platform_api_files`
 * (the dev login role needs membership, see migration 0027) and an S3/MinIO object store.
 * @param databaseUrl - Postgres connection string.
 * @param settings - object store endpoint, credentials and quota.
 * @param logger - receives a warning for every object that could not be removed (an orphan).
 * @returns the service, to be closed with `service.pool.end()`.
 */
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
