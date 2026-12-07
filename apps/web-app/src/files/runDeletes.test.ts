import { ApiError } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { runDeletes } from './runDeletes';
import { ME, file } from './sharedFilesView-harness';

type Items = Parameters<SharedFilesApi['batchDeleteSharedFiles']>[0];

const deletedAll = async (items: Items) => ({
  results: items.map(({ path }) => ({ path, status: 'deleted' as const })),
});

const files = (count: number) => Array.from({ length: count }, (_, i) => file(`f${i}.txt`, ME));

describe('runDeletes', () => {
  it('sends chunks of 500 with each listed version and reports progress', async () => {
    const batchDeleteSharedFiles = jest.fn(deletedAll);
    const progress = jest.fn();
    const outcome = await runDeletes({ batchDeleteSharedFiles }, files(1001), progress);
    expect(batchDeleteSharedFiles.mock.calls.map(([items]) => items.length)).toEqual([500, 500, 1]);
    expect(batchDeleteSharedFiles.mock.calls[0]?.[0][0]).toEqual({ path: 'f0.txt', version: 3 });
    expect(progress.mock.calls.map(([done]) => done)).toEqual([0, 500, 1000, 1001]);
    expect(outcome).toEqual({ deleted: 1001, failures: [] });
  });

  it('reports stale, missing and failed items without stopping', async () => {
    const batchDeleteSharedFiles = jest.fn(async () => ({
      results: [
        { path: 'f0.txt', status: 'stale' as const },
        { path: 'f1.txt', status: 'not_found' as const },
        { path: 'f2.txt', status: 'error' as const, error: 'internal_error' as const },
        { path: 'f3.txt', status: 'deleted' as const },
      ],
    }));
    const outcome = await runDeletes({ batchDeleteSharedFiles }, files(4), jest.fn());
    expect(outcome).toEqual({
      deleted: 1,
      failures: [
        { path: 'f0.txt', reason: 'stale' },
        { path: 'f1.txt', reason: 'not_found' },
        { path: 'f2.txt', reason: 'error' },
      ],
    });
  });

  it('marks the files of a refused chunk unsent and goes on with the next chunk', async () => {
    const refused = new ApiError(413, 'too_large');
    const batchDeleteSharedFiles = jest.fn(deletedAll).mockRejectedValueOnce(refused);
    const outcome = await runDeletes({ batchDeleteSharedFiles }, files(501), jest.fn());
    expect(batchDeleteSharedFiles).toHaveBeenCalledTimes(2);
    expect(outcome.deleted).toBe(1);
    expect(outcome.failures).toHaveLength(500);
    expect(outcome.failures[0]).toEqual({ path: 'f0.txt', reason: 'unsent' });
    expect(outcome.requestError).toBe(refused);
  });

  it('stops when the session has ended', async () => {
    const batchDeleteSharedFiles = jest.fn(deletedAll);
    batchDeleteSharedFiles.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    const outcome = await runDeletes({ batchDeleteSharedFiles }, files(501), jest.fn());
    expect(batchDeleteSharedFiles).toHaveBeenCalledTimes(1);
    expect(outcome.failures).toHaveLength(501);
  });
});
