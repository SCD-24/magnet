import type { Room, SharedFile } from '@magnet/api-contract';
import { act, render } from '@testing-library/react';
import type { Agent } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import type { StreamHandlers } from '../stream';
import { SharedFilesView } from './SharedFilesView';
import type { RoomLister } from './useRoomTitles';

const SHA256_HEX_LENGTH = 64;
const DEFAULT_SIZE = 2048;
export const VERSION = 3;

export const file = (
  path: string,
  actor: SharedFile['last_actor'],
  size = DEFAULT_SIZE,
): SharedFile => ({
  path,
  size,
  sha256: 'a'.repeat(SHA256_HEX_LENGTH),
  version: VERSION,
  updated_at: '2025-01-02T03:04:05.000Z',
  last_actor: actor,
});

export const agents = [{ id: 'ag1', handle: 'researcher' }] as unknown as Agent[];

export const ME = { kind: 'user', id: 'u1' } as const;
export const AGENT = { kind: 'agent', id: 'ag1' } as const;

type BatchItems = Parameters<SharedFilesApi['batchDeleteSharedFiles']>[0];

function fakeApi(list: () => SharedFile[]) {
  return {
    listSharedFiles: jest.fn(),
    listAllSharedFiles: jest.fn(async () => list()),
    uploadSharedFile: jest.fn(async (path: string) => file(path, ME)),
    downloadSharedFile: jest.fn(async (path: string) => ({
      blob: new Blob(['x']),
      name: path.split('/').pop() ?? path,
    })),
    deleteSharedFile: jest.fn(async () => undefined),
    moveSharedFile: jest.fn(async (_from: string, to: string) => file(to, ME)),
    batchDeleteSharedFiles: jest.fn(async (items: BatchItems) => ({
      results: items.map(({ path }) => ({ path, status: 'deleted' as const })),
    })),
  } as unknown as jest.Mocked<SharedFilesApi>;
}

export const roomsPage = (rooms: Room[]) => jest.fn(async () => ({ rooms, nextPageToken: '' }));

export function setup(initial: SharedFile[], listRooms: jest.Mock = roomsPage([])) {
  let files = initial;
  const api = fakeApi(() => files);
  let handlers: StreamHandlers | undefined;
  const stream = jest.fn((h: StreamHandlers) => {
    handlers = h;
    return () => undefined;
  });
  const onUnauthorized = jest.fn();
  const roomsApi: RoomLister = { listRooms };
  const view = render(<SharedFilesView {...{ api, agents, roomsApi, stream, onUnauthorized }} />);
  return {
    api,
    listRooms,
    unmount: view.unmount,
    onUnauthorized,
    change: (next: SharedFile[]) => {
      files = next;
    },
    emit: (type: string) =>
      act(() => {
        handlers?.onEvent({ type } as never);
      }),
  };
}
