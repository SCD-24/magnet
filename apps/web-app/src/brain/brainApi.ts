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

export interface BrainLessonQuery {
  groupBy?: BrainGroupKind;
  includeArchived?: boolean;
}

export interface BrainLessonsApi {
  listLessons(query?: BrainLessonQuery): Promise<BrainLessonList>;
  getLesson(id: string): Promise<BrainLessonDetail>;
  pinLesson(id: string, pinned?: boolean): Promise<BrainLesson>;
  editLesson(id: string, edit: BrainEditLessonRequest): Promise<BrainLesson>;
  deleteLesson(id: string): Promise<void>;
  pauseGroup(group: BrainLessonGroup): Promise<BrainGroupResponse>;
  deleteGroup(group: BrainLessonGroup): Promise<BrainGroupResponse>;
}

export interface BrainSettingsApi {
  getMode(): Promise<BrainModeSetting>;
  setMode(mode: BrainMode): Promise<BrainModeSetting>;
  getAgentMode(agentId: string): Promise<BrainModeSetting>;
  setAgentMode(agentId: string, mode: BrainMode): Promise<BrainModeSetting>;
  startOver(confirmClearDeleted: boolean): Promise<void>;
  stats(): Promise<BrainStats>;
}

export interface BrainThresholdsApi {
  thresholds?(): Promise<BrainThresholdList>;
  lockThreshold?(name: string, value?: number): Promise<BrainThreshold>;
  unlockThreshold?(name: string): Promise<BrainThreshold>;
  thresholdChanges?(limit: number): Promise<BrainThresholdChanges>;
}

export type BrainApi = BrainLessonsApi & BrainSettingsApi;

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
