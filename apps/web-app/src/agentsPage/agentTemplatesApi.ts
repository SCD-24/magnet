import {
  AgentTemplate,
  AgentTemplateBody,
  AgentTemplateList,
} from '@magnet/api-contract/agent-templates';
import { send, type ApiConfig } from '../api';

/** One agent definition as the API returns it, with the user's effective texts. */
export type AgentTemplateItem = AgentTemplate;

/** Texts of a definition the user saves. */
export type AgentTemplateTexts = Omit<AgentTemplateBody, 'setupKey'>;

/** What saving a definition sends: its texts and, when set, the key of the setup it starts with. */
export type AgentTemplateSave = AgentTemplateTexts & Pick<AgentTemplateBody, 'setupKey'>;

/** Calls of the agent definitions API (`/v1/me/agent-templates`). Failures reject with an ApiError. */
export interface AgentTemplatesApi {
  /** Built-in definitions in card order, then the user's own. */
  listTemplates(): Promise<AgentTemplateItem[]>;
  /** Adds one of the user's own definitions; 409 `template_limit` at the limit. */
  createTemplate(texts: AgentTemplateSave): Promise<AgentTemplateItem>;
  /** Overrides a built-in definition or edits one of the user's own. */
  updateTemplate(key: string, texts: AgentTemplateSave): Promise<AgentTemplateItem>;
  /** Resets a built-in definition to its default, or removes one of the user's own. */
  deleteTemplate(key: string): Promise<void>;
  /** Resets every built-in definition; the user's own are kept. */
  resetDefaults(): Promise<void>;
}

/**
 * Builds the agent definitions client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function agentTemplatesApi(config: ApiConfig): AgentTemplatesApi {
  const base = `${config.apiUrl}/v1/me/agent-templates`;
  const url = (key: string): string => `${base}/${encodeURIComponent(key)}`;
  return {
    listTemplates: async () => AgentTemplateList.parse(await send(config, base)).templates,
    createTemplate: async (texts) =>
      AgentTemplate.parse(await send(config, base, AgentTemplateBody.parse(texts))),
    updateTemplate: async (key, texts) =>
      AgentTemplate.parse(await send(config, url(key), AgentTemplateBody.parse(texts), 'PUT')),
    deleteTemplate: async (key) => {
      await send<void>(config, url(key), undefined, 'DELETE');
    },
    resetDefaults: async () => {
      await send<void>(config, `${base}:reset`, undefined, 'POST');
    },
  };
}
