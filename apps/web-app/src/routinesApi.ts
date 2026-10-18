import { Routine } from '@magnet/api-contract';
import { z } from 'zod';
import { send, type ApiConfig } from './api';

/** Most routines one list request may return. */
const MAX_PAGE_SIZE = 200;

/** A routine as the Platform API returns it: the contract routine plus version and next fire. */
export const RoutineJson = Routine.extend({
  version: z.number().int(),
  next_fire_at: z.string().nullable(),
});
/** Inferred type of {@link RoutineJson}. */
export type RoutineJson = z.infer<typeof RoutineJson>;

/** One firing of a routine; a skipped fire has no task and carries a `reason`. */
export const RoutineRunJson = z.object({
  task_id: z.string().nullable(),
  status: z.string().nullable(),
  started_at: z.string().min(1),
  finished_at: z.string().nullable(),
  skipped: z.boolean(),
  reason: z.string().nullable(),
  thread_id: z.string().nullable(),
});
/** Inferred type of {@link RoutineRunJson}. */
export type RoutineRunJson = z.infer<typeof RoutineRunJson>;

export const RoutinesPage = z.object({
  routines: z.array(RoutineJson),
  nextAfter: z.string().nullable(),
});
/** One page of routines, newest first. */
export type RoutinesPage = z.infer<typeof RoutinesPage>;

export const RoutineRunsPage = z.object({
  runs: z.array(RoutineRunJson),
  nextAfter: z.string().nullable(),
});
/** One page of routine runs, newest first. */
export type RoutineRunsPage = z.infer<typeof RoutineRunsPage>;

/** Cursor paging options of the routine list calls. */
export interface RoutinesQuery {
  after?: string;
  limit?: number;
}

/** The fields a schedule routine is created with. */
export interface NewRoutine {
  name: string;
  prompt: string;
  cron: string;
  timezone: string;
  enabled: boolean;
}

/** Editable fields of a routine; an event routine only takes `name` and `prompt`. */
export type RoutineChanges = Partial<NewRoutine>;

/** Calls of the routines API. Failures reject with an ApiError. */
export interface RoutinesApi {
  /** One page of an agent's routines. */
  listRoutines(agentId: string, query?: RoutinesQuery): Promise<RoutinesPage>;
  /** Every routine of an agent, following `nextAfter` to the last page. */
  listAllRoutines(agentId: string): Promise<RoutineJson[]>;
  /** Pauses or resumes a routine; a stale `expectedVersion` answers 409 `version_conflict`. */
  setRoutineEnabled(id: string, enabled: boolean, expectedVersion: number): Promise<RoutineJson>;
  /** Creates a schedule routine for an agent. */
  createRoutine(agentId: string, routine: NewRoutine): Promise<RoutineJson>;
  /** Saves changes to a routine; a stale `expectedVersion` answers 409 `version_conflict`. */
  updateRoutine(id: string, changes: RoutineChanges, expectedVersion: number): Promise<RoutineJson>;
  /** Deletes a routine. */
  deleteRoutine(id: string): Promise<void>;
  /** One page of a routine's runs. */
  listRoutineRuns(id: string, query?: RoutinesQuery): Promise<RoutineRunsPage>;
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

/**
 * Creates the routines client. Every call sends the current bearer token.
 * @param config - base URLs and token getter.
 * @returns the routines API.
 */
export function routinesApi(config: ApiConfig): RoutinesApi {
  const { routineUrl, listRoutines, listRoutineRuns } = pagingCalls(config, `${config.apiUrl}/v1`);
  return {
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
