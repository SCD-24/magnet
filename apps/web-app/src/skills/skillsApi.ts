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

/** One skill of the user as the API returns it. */
export type SkillItem = Skill;
/** The texts of a skill: name, description and instructions. */
export type SkillTexts = SkillBody;
/** One skill of an agent, with whether it is switched on for that agent. */
export type AgentSkillItem = AgentSkill;

/** Calls of the skills API (`/v1/me/skills`). Failures reject with an ApiError. */
export interface SkillsApi {
  /** Built-in skills (with the user's changes) in list order, then the user's own. */
  listSkills(): Promise<SkillItem[]>;
  /** Adds one of the user's own skills; 409 `skill_name_taken` or `skill_limit` refuse it. */
  createSkill(texts: SkillTexts): Promise<SkillItem>;
  /** Saves the texts of a built-in skill (as the user's change) or of one of the user's own. */
  updateSkill(key: string, texts: SkillTexts): Promise<SkillItem>;
  /** Resets a built-in skill to its default, or deletes one of the user's own. */
  deleteSkill(key: string): Promise<void>;
  /** Resets every built-in skill to its default; the user's own stay. */
  resetDefaults(): Promise<void>;
}

/** Calls of the saved versions of a skill (`/v1/me/skills/:key/versions` and `/rollback`). */
export interface SkillHistoryApi {
  /** Every saved version of the skill, newest first; 404 `unknown_skill` refuses an unknown key. */
  versions(key: string): Promise<SkillVersion[]>;
  /** Makes the texts of `version` the skill's current texts as a new version; 404 `unknown_version`, 409 `skill_gone`. */
  rollback(key: string, version: number): Promise<void>;
}

/** Calls of the reach of a skill (`/v1/me/skills/:key/widen`). */
export interface SkillReachApi {
  /**
   * Makes a scoped skill available to all the user's agents; 404 `unknown_skill` refuses an unknown
   * key.
   */
  widen(key: string): Promise<void>;
}

/** Calls of the user's default of a skill (`/v1/me/skills/:key/default`). */
export interface SkillDefaultsApi {
  /** Saves whether the skill is on by default for the user's agents; resolves with the skill. */
  setDefault(key: string, enabled: boolean): Promise<SkillItem>;
  /** Drops the user's default, so the skill's own default applies again. */
  clearDefault(key: string): Promise<void>;
}

/** Calls of the per-agent skill switches (`/v1/agents/:id/skills`). */
export interface AgentSkillsApi {
  /** Every skill with whether it is on for the agent. */
  listAgentSkills(agentId: string): Promise<AgentSkillItem[]>;
  /** Switches one skill on or off for the agent; resolves with the saved skill. */
  setAgentSkill(agentId: string, key: string, enabled: boolean): Promise<AgentSkillItem>;
}

/** Every call of the skills client. */
type SkillsClient = SkillsApi & SkillHistoryApi & SkillReachApi & SkillDefaultsApi;

/**
 * Builds the skills client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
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

/** The default calls of the skills client, under `url(key)/default`. */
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

/**
 * Builds the per-agent skills client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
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
