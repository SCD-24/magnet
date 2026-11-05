/**
 * Checkpointed tool results in a real MinIO `magnet-shared` bucket (issue #270): a result saved by
 * one worker's store client is read back through a fresh client, as a retried activity that lands
 * on another worker would. Runs as agent-worker's own MinIO user (`magnet-agent-worker`, created
 * by infra/minio/bootstrap-buckets.sh), so it also proves the worker's policy covers its real
 * calls. Needs `SHARED_FILES_S3_ENDPOINT` and `MINIO_AGENT_WORKER_PASSWORD`; skipped without
 * them, and failing instead under `REQUIRE_INTEGRATION_SERVICES=1`.
 */
import { randomUUID } from 'node:crypto';
import { SHARED_BUCKET, createS3Store } from '@magnet/db';
import type { StepUsage } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import {
  CHECKPOINT_INLINE_LIMIT_BYTES,
  memoryCheckpoint,
  sharedFilesResultStore,
} from './checkpoint.js';
import type { CheckpointRound } from './checkpoint.js';

const endpoint = process.env['SHARED_FILES_S3_ENDPOINT'];
const accessKey = 'magnet-agent-worker';
const secretKey = process.env['MINIO_AGENT_WORKER_PASSWORD'];
const configured = endpoint !== undefined && secretKey !== undefined;

const usage: StepUsage = {
  model: 'm',
  provider: 'p',
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsdMicros: 1,
  pricingKnown: true,
};

/** A fresh client of the bucket, as each worker process builds its own. */
const client = () =>
  sharedFilesResultStore(
    createS3Store({
      endpoint: endpoint ?? '',
      accessKey,
      secretKey: secretKey ?? '',
      region: process.env['SHARED_FILES_S3_REGION'],
      bucket: SHARED_BUCKET,
    }),
  );

if (!configured && process.env['REQUIRE_INTEGRATION_SERVICES'] === '1') {
  describe('step checkpoints in MinIO (services required)', () => {
    it('has the MinIO variables', () => {
      throw new Error(
        'REQUIRE_INTEGRATION_SERVICES=1 but SHARED_FILES_S3_ENDPOINT or MINIO_AGENT_WORKER_PASSWORD is unset',
      );
    });
  });
}

describe.skipIf(!configured)('step checkpoints in the shared-files bucket (MinIO)', () => {
  it('resolves a result saved by one store instance through a fresh instance, then removes it', async () => {
    const big = `${randomUUID()}:${'é'.repeat(CHECKPOINT_INLINE_LIMIT_BYTES)}`;
    const key = `task-${randomUUID()}:0`;
    const round: CheckpointRound = {
      roundIndex: 0,
      assistant: [{ type: 'tool_use', id: 'u0', name: 'read', input: {} }],
      results: [{ type: 'tool_result', toolUseId: 'u0', content: big, isError: false }],
    };
    const first = memoryCheckpoint(key, { store: client() });
    await first.save(round, usage);
    expect(JSON.stringify(first.details.value)).not.toContain(big);

    const retry = memoryCheckpoint(key, { store: client(), details: first.details });
    const loaded = await retry.load();
    expect(loaded?.rounds[0]?.results[0]?.content).toBe(big);
    expect(loaded?.rounds[0]).toEqual(round);

    await first.discard();
    const gone = memoryCheckpoint(key, { store: client(), details: first.details });
    expect(await gone.load()).toBeUndefined();
  });
});
