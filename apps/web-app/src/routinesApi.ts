import { Routine, type Room, type RoutineDelivery } from '@magnet/api-contract';
import { z } from 'zod';
import { send, type ApiConfig } from './api';
import { roomsApi, type RoomsApi } from './roomsApi';

const MAX_PAGE_SIZE = 200;

export const RoutineJson = Routine.extend({
  version: z.number().int(),
  next_fire_at: z.string().nullable(),
});
export type RoutineJson = z.infer<typeof RoutineJson>;

export const RoutineRunJson = z.object({
  task_id: z.string().nullable(),
  status: z.string().nullable(),
  started_at: z.string().min(1),
  finished_at: z.string().nullable(),
  skipped: z.boolean(),
  reason: z.string().nullable(),
  thread_id: z.string().nullable(),
});
export type RoutineRunJson = z.infer<typeof RoutineRunJson>;

export const RoutinesPage = z.object({
  routines: z.array(RoutineJson),
  nextAfter: z.string().nullable(),
});
export type RoutinesPage = z.infer<typeof RoutinesPage>;

export const RoutineRunsPage = z.object({
  runs: z.array(RoutineRunJson),
  nextAfter: z.string().nullable(),
});
export type RoutineRunsPage = z.infer<typeof RoutineRunsPage>;

export interface RoutinesQuery {
  after?: string;
  limit?: number;
}

export interface NewRoutine {
  name: string;
  prompt: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  delivery: RoutineDelivery;
  delivery_room_id: string | null;
}

export type RoutineChanges = Partial<NewRoutine>;

export interface RoutinesApi {
  listRoutines(agentId: string, query?: RoutinesQuery): Promise<RoutinesPage>;
  listAllRoutines(agentId: string): Promise<RoutineJson[]>;
  setRoutineEnabled(id: string, enabled: boolean, expectedVersion: number): Promise<RoutineJson>;
  createRoutine(agentId: string, routine: NewRoutine): Promise<RoutineJson>;
  updateRoutine(id: string, changes: RoutineChanges, expectedVersion: number): Promise<RoutineJson>;
  deleteRoutine(id: string): Promise<void>;
  listRoutineRuns(id: string, query?: RoutinesQuery): Promise<RoutineRunsPage>;
  listAgentRooms(agentId: string): Promise<Room[]>;
  getDeliveryRoom(roomId: string): Promise<Room>;
}

function withQuery(base: string, query: RoutinesQuery): string {
  const params = new URLSearchParams();
  if (query.after !== undefined) params.set('after', query.after);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const text = params.toString();
  return text ? `${base}?${text}` : base;
}

async function listEverything(
  list: RoutinesApi['listRoutines'],
  agentId: string,
): Promise<RoutineJson[]> {
  const routines: RoutineJson[] = [];
  let after: string | undefined;
  do {
    const page = await list(agentId, { after, limit: MAX_PAGE_SIZE });
    routines.push(...page.routines);
    after = page.nextAfter ?? undefined;
  } while (after);
  return routines;
}

async function agentRooms(rooms: RoomsApi, agentId: string): Promise<Room[]> {
  const found: Room[] = [];
  let pageToken: string | undefined;
  do {
    const page = await rooms.listRooms(pageToken ? { agentId, pageToken } : { agentId });
    found.push(...page.rooms);
    pageToken = page.nextPageToken || undefined;
  } while (pageToken);
  return found;
}

function sharedGetRoom(rooms: RoomsApi): (roomId: string) => Promise<Room> {
  const inFlight = new Map<string, Promise<Room>>();
  return (roomId) => {
    const pending = inFlight.get(roomId);
    if (pending) return pending;
    const request = rooms.getRoom(roomId).finally(() => inFlight.delete(roomId));
    inFlight.set(roomId, request);
    return request;
  };
}

function roomCalls(config: ApiConfig): Pick<RoutinesApi, 'listAgentRooms' | 'getDeliveryRoom'> {
  const rooms = roomsApi(config);
  return {
    listAgentRooms: (agentId) => agentRooms(rooms, agentId),
    getDeliveryRoom: sharedGetRoom(rooms),
  };
}

function pagingCalls(config: ApiConfig, base: string) {
  const routineUrl = (id: string): string => `${base}/routines/${encodeURIComponent(id)}`;
  const listRoutines: RoutinesApi['listRoutines'] = async (agentId, query = {}) => {
    const url = `${base}/agents/${encodeURIComponent(agentId)}/routines`;
    return RoutinesPage.parse(await send<unknown>(config, withQuery(url, query)));
  };
  const listRoutineRuns: RoutinesApi['listRoutineRuns'] = async (id, query = {}) => {
    const url = withQuery(`${routineUrl(id)}/runs`, query);
    return RoutineRunsPage.parse(await send<unknown>(config, url));
  };
  return { routineUrl, listRoutines, listRoutineRuns };
}

export function routinesApi(config: ApiConfig): RoutinesApi {
  const { routineUrl, listRoutines, listRoutineRuns } = pagingCalls(config, `${config.apiUrl}/v1`);
  return {
    ...roomCalls(config),
    listRoutines,
    listRoutineRuns,
    listAllRoutines: (agentId) => listEverything(listRoutines, agentId),
    createRoutine: async (agentId, routine) => {
      const url = `${config.apiUrl}/v1/agents/${encodeURIComponent(agentId)}/routines`;
      const body = { ...routine, kind: 'schedule' };
      return RoutineJson.parse(await send<unknown>(config, url, body, 'POST'));
    },
    updateRoutine: async (id, changes, expectedVersion) => {
      const body = { ...changes, expected_version: expectedVersion };
      return RoutineJson.parse(await send<unknown>(config, routineUrl(id), body, 'PATCH'));
    },
    setRoutineEnabled: async (id, enabled, expectedVersion) => {
      const body = { enabled, expected_version: expectedVersion };
      return RoutineJson.parse(await send<unknown>(config, routineUrl(id), body, 'PATCH'));
    },
    deleteRoutine: async (id) => {
      await send<unknown>(config, routineUrl(id), undefined, 'DELETE');
    },
  };
}
