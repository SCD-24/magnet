import {
  BrainEditLessonRequest,
  BrainGroupResponse,
  BrainLesson,
  BrainLessonDetail,
  BrainLessonList,
  BrainModeSetting,
  BrainPinLessonRequest,
  BrainSetModeRequest,
  BrainStartOverRequest,
  BrainStats,
  BrainThreshold,
  BrainThresholdChanges,
  BrainThresholdList,
  BrainThresholdLockRequest,
  type BrainGroupKind,
  type BrainLessonGroup,
  type BrainMode,
} from '@magnet/api-contract';
import { send, withQuery, type ApiConfig } from '../api';

/** Filters of `GET /v1/me/brain/lessons`. */
export interface BrainLessonQuery {
  /** Groups the lessons by tool (the server default) or by program. */
  groupBy?: BrainGroupKind;
  /** Also lists archived lessons. */
  includeArchived?: boolean;
}

/** Calls over the user's lessons and their tool or program groups (`/v1/me/brain`). */
export interface BrainLessonsApi {
  /** Lessons and their group totals, grouped by tool unless `query.groupBy` says program. */
  listLessons(query?: BrainLessonQuery): Promise<BrainLessonList>;
  /** One lesson and the ids of the tasks that evidence it. */
  getLesson(id: string): Promise<BrainLessonDetail>;
  /** Pins or unpins a lesson; with no `pinned` the server pins it. */
  pinLesson(id: string, pinned?: boolean): Promise<BrainLesson>;
  /** Saves the user's text of a lesson; 409 `version_conflict` when its version is stale. */
  editLesson(id: string, edit: BrainEditLessonRequest): Promise<BrainLesson>;
  /** Deletes a lesson. */
  deleteLesson(id: string): Promise<void>;
  /** Toggles the pause of one tool or program: pausing a paused group resumes it. */
  pauseGroup(group: BrainLessonGroup): Promise<BrainGroupResponse>;
  /** Deletes every lesson of one tool or program; the answer is never paused. */
  deleteGroup(group: BrainLessonGroup): Promise<BrainGroupResponse>;
}

/** Calls over the brain modes, statistics and start-over (`/v1/me/brain`, `/v1/agents/:id/brain`). */
export interface BrainSettingsApi {
  /** The user's default brain mode. */
  getMode(): Promise<BrainModeSetting>;
  /** Sets the user's default brain mode. */
  setMode(mode: BrainMode): Promise<BrainModeSetting>;
  /** The brain mode of one of the user's agents. */
  getAgentMode(agentId: string): Promise<BrainModeSetting>;
  /** Sets the brain mode of one of the user's agents. */
  setAgentMode(agentId: string, mode: BrainMode): Promise<BrainModeSetting>;
  /** Clears what the brain learned; `confirmClearDeleted` also clears deleted lessons. */
  startOver(confirmClearDeleted: boolean): Promise<void>;
  /** Lesson counts by state and how often served lessons matched the agent's own recovery. */
  stats(): Promise<BrainStats>;
}

/**
 * Calls over the brain thresholds (`/v1/me/brain/thresholds`). Optional so a client without them
 * still works; kept out of {@link BrainSettingsApi} so its key list stays the older calls.
 */
export interface BrainThresholdsApi {
  /** The brain's tunable thresholds with their bounds; absent on a client that predates them. */
  thresholds?(): Promise<BrainThresholdList>;
  /** Stops the brain tuning a threshold; locks at `value` (inside its bounds) or the current one. */
  lockThreshold?(name: string, value?: number): Promise<BrainThreshold>;
  /** Lets the brain tune a threshold again. */
  unlockThreshold?(name: string): Promise<BrainThreshold>;
  /** The latest threshold changes, newest first. */
  thresholdChanges?(limit: number): Promise<BrainThresholdChanges>;
}

/** Calls of the brain API that every client has. Failures reject with an ApiError. */
export type BrainApi = BrainLessonsApi & BrainSettingsApi;

/** What the Lessons page takes: the brain API and, when present, the threshold calls. */
export type BrainClient = BrainApi & BrainThresholdsApi;

const lessonUrl = (base: string, id: string): string => `${base}/lessons/${encodeURIComponent(id)}`;

function lessonCalls(
  config: ApiConfig,
  base: string,
): Pick<BrainLessonsApi, 'listLessons' | 'getLesson'> {
  return {
    listLessons: async (query = {}) =>
      BrainLessonList.parse(
        await send(
          config,
          withQuery(`${base}/lessons`, {
            group_by: query.groupBy,
            include_archived: query.includeArchived,
          }),
        ),
      ),
    getLesson: async (id) => BrainLessonDetail.parse(await send(config, lessonUrl(base, id))),
  };
}

function lessonEditCalls(
  config: ApiConfig,
  base: string,
): Pick<BrainLessonsApi, 'pinLesson' | 'editLesson' | 'deleteLesson'> {
  return {
    pinLesson: async (id, pinned) =>
      BrainLesson.parse(
        await send(
          config,
          `${lessonUrl(base, id)}/pin`,
          pinned === undefined ? undefined : BrainPinLessonRequest.parse({ pinned }),
          'POST',
        ),
      ),
    editLesson: async (id, edit) =>
      BrainLesson.parse(
        await send(config, lessonUrl(base, id), BrainEditLessonRequest.parse(edit), 'PATCH'),
      ),
    deleteLesson: async (id) => {
      await send<void>(config, lessonUrl(base, id), undefined, 'DELETE');
    },
  };
}

function groupCalls(
  config: ApiConfig,
  base: string,
): Pick<BrainLessonsApi, 'pauseGroup' | 'deleteGroup'> {
  const group = (g: BrainLessonGroup, verb: string): string =>
    `${base}/groups/${g.kind}/${encodeURIComponent(g.name)}/${verb}`;
  const post = async (g: BrainLessonGroup, verb: string): Promise<BrainGroupResponse> =>
    BrainGroupResponse.parse(await send(config, group(g, verb), undefined, 'POST'));
  return {
    pauseGroup: (g) => post(g, 'pause'),
    deleteGroup: (g) => post(g, 'delete'),
  };
}

function thresholdCalls(config: ApiConfig, base: string): Required<BrainThresholdsApi> {
  const post = async (name: string, verb: string, body?: object): Promise<BrainThreshold> =>
    BrainThreshold.parse(
      await send(config, `${base}/thresholds/${encodeURIComponent(name)}/${verb}`, body, 'POST'),
    );
  const lock = BrainThresholdLockRequest;
  return {
    thresholds: async () => BrainThresholdList.parse(await send(config, `${base}/thresholds`)),
    lockThreshold: (name, value) =>
      post(name, 'lock', value === undefined ? undefined : lock.parse({ value })),
    unlockThreshold: (name) => post(name, 'unlock'),
    thresholdChanges: async (limit) =>
      BrainThresholdChanges.parse(
        await send(config, withQuery(`${base}/thresholds/changes`, { limit })),
      ),
  };
}

function settingsCalls(config: ApiConfig, base: string): BrainSettingsApi {
  const agentMode = (agentId: string): string =>
    `${config.apiUrl}/v1/agents/${encodeURIComponent(agentId)}/brain/mode`;
  const putMode = async (url: string, mode: BrainMode): Promise<BrainModeSetting> =>
    BrainModeSetting.parse(await send(config, url, BrainSetModeRequest.parse({ mode }), 'PUT'));
  return {
    getMode: async () => BrainModeSetting.parse(await send(config, `${base}/mode`)),
    setMode: (mode) => putMode(`${base}/mode`, mode),
    getAgentMode: async (agentId) => BrainModeSetting.parse(await send(config, agentMode(agentId))),
    setAgentMode: (agentId, mode) => putMode(agentMode(agentId), mode),
    startOver: async (confirmClearDeleted) => {
      const body = BrainStartOverRequest.parse({ confirm_clear_deleted: confirmClearDeleted });
      await send<void>(config, `${base}/start-over`, body, 'POST');
    },
    stats: async () => BrainStats.parse(await send(config, `${base}/stats`)),
  };
}

/**
 * Builds the brain client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function brainApi(config: ApiConfig): BrainApi & Required<BrainThresholdsApi> {
  const base = `${config.apiUrl}/v1/me/brain`;
  return {
    ...lessonCalls(config, base),
    ...lessonEditCalls(config, base),
    ...groupCalls(config, base),
    ...settingsCalls(config, base),
    ...thresholdCalls(config, base),
  };
}
