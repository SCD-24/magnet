import { z } from 'zod';
import type { FirstPartyToolId } from './first-party-tools.js';

export const TOOL_RISKS = ['read', 'write-reversible', 'write-irreversible', 'spend'] as const;

export const WRITE_RISKS: ReadonlySet<string> = new Set(TOOL_RISKS.filter((r) => r !== 'read'));

export const ToolRisk = z.enum(TOOL_RISKS);
export type ToolRisk = z.infer<typeof ToolRisk>;

export const ToolCatalogAction = z.object({
  name: z.string(),
  description: z.string(),
  risk: ToolRisk,
});
export type ToolCatalogAction = z.infer<typeof ToolCatalogAction>;

export const TOOL_DISPLAY_NAMES: Readonly<Record<FirstPartyToolId, string>> = {
  web_fetch: 'Web fetch',
  web_search: 'Web search',
  files: 'Files',
  computer: 'Computer',
  routines: 'Routines',
  skills: 'Skills',
  secrets: 'Secrets',
  rooms: 'Rooms',
  plan: 'Plan',
  memory: 'Memory search',
  resolve_link: 'Resolve link',
  linkedin_jobs: 'LinkedIn jobs',
  ask_user: 'Ask the user',
  work_item: 'Work items',
  decision: 'Decisions',
};

export const ToolCatalogEntry = z.object({
  id: z.string(),
  name: z.string(),
  displayName: z.string(),
  description: z.string(),
  actions: z.array(ToolCatalogAction),
  includeInNewAgents: z.boolean(),
  default: z.boolean(),
});
export type ToolCatalogEntry = z.infer<typeof ToolCatalogEntry>;

export const ToolCatalogList = z.object({ tools: z.array(ToolCatalogEntry) });
export type ToolCatalogList = z.infer<typeof ToolCatalogList>;

export const PutToolDefault = z.object({ includeInNewAgents: z.boolean() }).strict();
export type PutToolDefault = z.infer<typeof PutToolDefault>;
