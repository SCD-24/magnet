import {
  CreateRoomPauseResult,
  ResumeRoomPauseResult,
  Room,
  RoomDetail,
  RoomMember,
  type CreateRoom,
  type RoomWake,
  type UpdateRoom,
} from '@magnet/api-contract';
import { z } from 'zod';
import { ApiError, send, type ApiConfig } from './api';

/**
 * A room with its agent members, as GET /v1/rooms/:id and POST /v1/rooms return it; GET also
 * carries `active_pause`, the user pause in force (null or absent when none).
 */
export { RoomDetail };

export const RoomsPage = z.object({ rooms: z.array(Room), nextPageToken: z.string() });

/** Page of rooms; `nextPageToken` is empty on the last page. */
export interface RoomsPageResult {
  rooms: Room[];
  nextPageToken: string;
}

/** Options of GET /v1/rooms. */
export interface ListRoomsQuery {
  /** Only the rooms this agent is a member of. */
  agentId?: string;
  includeArchived?: boolean;
  pageToken?: string;
  limit?: number;
}

const HTTP_CONFLICT = 409;

/** The fresh room a 409 `version_conflict` carries in its body, or undefined for any other failure. */
export function conflictRoom(error: unknown): Room | undefined {
  if (!(error instanceof ApiError) || error.status !== HTTP_CONFLICT) return undefined;
  if (error.reason !== 'version_conflict') return undefined;
  const body = error.body as { room?: unknown } | null;
  const parsed = Room.safeParse(body?.room);
  return parsed.success ? parsed.data : undefined;
}

/** Room calls. Failures reject with an ApiError (409 `version_conflict` carries the fresh room). */
export interface RoomsApi {
  listRooms(query?: ListRoomsQuery): Promise<RoomsPageResult>;
  getRoom(roomId: string): Promise<RoomDetail>;
  createRoom(input: z.input<typeof CreateRoom>): Promise<RoomDetail>;
  updateRoom(roomId: string, expectedVersion: number, patch: UpdateRoom): Promise<Room>;
  putRoomMember(roomId: string, agentId: string, wake: RoomWake): Promise<RoomMember>;
  removeRoomMember(roomId: string, agentId: string): Promise<void>;
  /** Permanently deletes an archived room with its messages; 409 `not_archived` otherwise. */
  deleteRoom(roomId: string): Promise<void>;
  /** Pauses the room for the user (once: a paused room answers `alreadyPaused`); 409 `room_archived`. */
  pauseRoom(roomId: string): Promise<CreateRoomPauseResult>;
  /** Ends a user or hop_limit pause, waking the agents it held; 404 for an unknown room or pause. */
  resumeRoomPause(roomId: string, correlationId: string): Promise<ResumeRoomPauseResult>;
}

function roomUrl(config: ApiConfig, roomId: string): string {
  return `${config.apiUrl}/v1/rooms/${encodeURIComponent(roomId)}`;
}

function memberUrl(config: ApiConfig, roomId: string, agentId: string): string {
  return `${roomUrl(config, roomId)}/members/${encodeURIComponent(agentId)}`;
}

function resumeUrl(config: ApiConfig, roomId: string, correlationId: string): string {
  return `${roomUrl(config, roomId)}/pauses/${encodeURIComponent(correlationId)}/resume`;
}

function listUrl(config: ApiConfig, query: ListRoomsQuery): string {
  const params = new URLSearchParams();
  if (query.agentId !== undefined) params.set('agent_id', query.agentId);
  if (query.includeArchived === true) params.set('include_archived', 'true');
  if (query.pageToken) params.set('pageToken', query.pageToken);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const text = params.toString();
  return `${config.apiUrl}/v1/rooms${text ? `?${text}` : ''}`;
}

async function del(config: ApiConfig, url: string): Promise<void> {
  await send<unknown>(config, url, undefined, 'DELETE');
}

async function pause(config: ApiConfig, roomId: string): Promise<CreateRoomPauseResult> {
  const url = `${roomUrl(config, roomId)}/pauses`;
  return CreateRoomPauseResult.parse(await send<unknown>(config, url, undefined, 'POST'));
}

async function resume(config: ApiConfig, roomId: string, correlationId: string) {
  const url = resumeUrl(config, roomId, correlationId);
  return ResumeRoomPauseResult.parse(await send<unknown>(config, url, undefined, 'POST'));
}

/**
 * Creates the room calls.
 * @param config - base URLs and token getter.
 * @returns the rooms API.
 */
export function roomsApi(config: ApiConfig): RoomsApi {
  return {
    listRooms: async (query = {}) => {
      return RoomsPage.parse(await send<unknown>(config, listUrl(config, query)));
    },
    getRoom: async (roomId) =>
      RoomDetail.parse(await send<unknown>(config, roomUrl(config, roomId))),
    createRoom: async (input) => {
      return RoomDetail.parse(await send<unknown>(config, `${config.apiUrl}/v1/rooms`, input));
    },
    updateRoom: async (roomId, expectedVersion, patch) => {
      const body = { ...patch, expected_version: expectedVersion };
      return Room.parse(await send<unknown>(config, roomUrl(config, roomId), body, 'PATCH'));
    },
    putRoomMember: async (roomId, agentId, wake) => {
      const url = memberUrl(config, roomId, agentId);
      return RoomMember.parse(await send<unknown>(config, url, { wake }, 'PUT'));
    },
    removeRoomMember: (roomId, agentId) => del(config, memberUrl(config, roomId, agentId)),
    deleteRoom: (roomId) => del(config, roomUrl(config, roomId)),
    pauseRoom: (roomId) => pause(config, roomId),
    resumeRoomPause: (roomId, correlationId) => resume(config, roomId, correlationId),
  };
}
