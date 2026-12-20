import { SkillRollbackRequest, SkillVersionList, type SkillVersion } from '@magnet/api-contract';
import {
  AgentSkill,
  AgentSkillList,
  PutAgentSkill,
  PutSkillDefault,
  Skill,
  SkillBody,
  SkillList,
} from '@magnet/api-contract/skills';
import { send, type ApiConfig } from '../api';

export type SkillItem = Skill;
export type SkillTexts = SkillBody;
export type AgentSkillItem = AgentSkill;

export interface SkillsApi {
  listSkills(): Promise<SkillItem[]>;
  createSkill(texts: SkillTexts): Promise<SkillItem>;
  updateSkill(key: string, texts: SkillTexts): Promise<SkillItem>;
  deleteSkill(key: string): Promise<void>;
  resetDefaults(): Promise<void>;
}

export interface SkillHistoryApi {
  versions(key: string): Promise<SkillVersion[]>;
  rollback(key: string, version: number): Promise<void>;
}

export interface SkillReachApi {
  widen(key: string): Promise<void>;
}

export interface SkillDefaultsApi {
  setDefault(key: string, enabled: boolean): Promise<SkillItem>;
  clearDefault(key: string): Promise<void>;
}

export interface AgentSkillsApi {
  listAgentSkills(agentId: string): Promise<AgentSkillItem[]>;
  setAgentSkill(agentId: string, key: string, enabled: boolean): Promise<AgentSkillItem>;
}

type SkillsClient = SkillsApi & SkillHistoryApi & SkillReachApi & SkillDefaultsApi;

export function skillsApi(config: ApiConfig): SkillsClient {
  const base = `${config.apiUrl}/v1/me/skills`;
  const url = (key: string): string => `${base}/${encodeURIComponent(key)}`;
  return {
    listSkills: async () => SkillList.parse(await send(config, base)).skills,
    createSkill: async (texts) => Skill.parse(await send(config, base, SkillBody.parse(texts))),
    updateSkill: async (key, texts) =>
      Skill.parse(await send(config, url(key), SkillBody.parse(texts), 'PUT')),
    deleteSkill: async (key) => {
      await send<void>(config, url(key), undefined, 'DELETE');
    },
    resetDefaults: async () => {
      await send<void>(config, `${base}:reset`, {});
    },
    versions: async (key) =>
      SkillVersionList.parse(await send(config, `${url(key)}/versions`)).versions,
    rollback: async (key, version) => {
      await send<unknown>(config, `${url(key)}/rollback`, SkillRollbackRequest.parse({ version }));
    },
    widen: async (key) => {
      await send<void>(config, `${url(key)}/widen`, {});
    },
    ...skillDefaultsApi(config, url),
  };
}

function skillDefaultsApi(config: ApiConfig, url: (key: string) => string): SkillDefaultsApi {
  return {
    setDefault: async (key, enabled) =>
      Skill.parse(
        await send(config, `${url(key)}/default`, PutSkillDefault.parse({ enabled }), 'PUT'),
      ),
    clearDefault: async (key) => {
      await send<void>(config, `${url(key)}/default`, undefined, 'DELETE');
    },
  };
}

export function agentSkillsApi(config: ApiConfig): AgentSkillsApi {
  const base = (agentId: string): string =>
    `${config.apiUrl}/v1/agents/${encodeURIComponent(agentId)}/skills`;
  return {
    listAgentSkills: async (agentId) =>
      AgentSkillList.parse(await send(config, base(agentId))).skills,
    setAgentSkill: async (agentId, key, enabled) =>
      AgentSkill.parse(
        await send(
          config,
          `${base(agentId)}/${encodeURIComponent(key)}`,
          PutAgentSkill.parse({ enabled }),
          'PUT',
        ),
      ),
  };
}
