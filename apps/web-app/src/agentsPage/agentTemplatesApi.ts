import {
  AgentTemplate,
  AgentTemplateBody,
  AgentTemplateList,
} from '@magnet/api-contract/agent-templates';
import { send, type ApiConfig } from '../api';

export type AgentTemplateItem = AgentTemplate;

export type AgentTemplateTexts = Omit<AgentTemplateBody, 'setupKey'>;

export type AgentTemplateSave = AgentTemplateTexts & Pick<AgentTemplateBody, 'setupKey'>;

export interface AgentTemplatesApi {
  listTemplates(): Promise<AgentTemplateItem[]>;
  createTemplate(texts: AgentTemplateSave): Promise<AgentTemplateItem>;
  updateTemplate(key: string, texts: AgentTemplateSave): Promise<AgentTemplateItem>;
  deleteTemplate(key: string): Promise<void>;
  resetDefaults(): Promise<void>;
}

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
