import { z } from 'zod';
import type { FirstPartyToolId } from './first-party-tools.js';

/** Risk classes of a first-party tool action, as the seeds declare them. */
export const TOOL_RISKS = ['read', 'write-reversible', 'write-irreversible', 'spend'] as const;

/**
 * Risk classes of actions that change state: every risk class except `read`, so a class added to
 * TOOL_RISKS counts as a write by default.
 */
export const WRITE_RISKS: ReadonlySet<string> = new Set(TOOL_RISKS.filter((r) => r !== 'read'));

/** Risk class of one tool action. */
export const ToolRisk = z.enum(TOOL_RISKS);
/** Inferred type of {@link ToolRisk}. */
export type ToolRisk = z.infer<typeof ToolRisk>;

/** One action of a first-party tool, with its description and risk class. */
export const ToolCatalogAction = z.object({
  name: z.string(),
  description: z.string(),
  risk: ToolRisk,
});
/** Inferred type of {@link ToolCatalogAction}. */
export type ToolCatalogAction = z.infer<typeof ToolCatalogAction>;

/**
 * Human-facing name of each first-party tool, as the Tools page headings and labels show it. The
 * model-facing `name` of a seed is not unique (web_fetch and web_search are both `web`), so UIs
 * use this instead. Every first-party tool id must have an entry.
 */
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
};

/**
 * One first-party tool as `GET /v1/me/tools` lists it. `includeInNewAgents` is the caller's
 * effective choice (their override, else `default`); `default` is whether new agents get the
 * tool when the caller has chosen nothing. `name` is the model-facing name; `displayName` is the
 * unique human-facing one.
 */
export const ToolCatalogEntry = z.object({
  id: z.string(),
  name: z.string(),
  displayName: z.string(),
  description: z.string(),
  actions: z.array(ToolCatalogAction),
  includeInNewAgents: z.boolean(),
  default: z.boolean(),
});
/** Inferred type of {@link ToolCatalogEntry}. */
export type ToolCatalogEntry = z.infer<typeof ToolCatalogEntry>;

/** Response of `GET /v1/me/tools`: every first-party tool, in catalogue order. */
export const ToolCatalogList = z.object({ tools: z.array(ToolCatalogEntry) });
/** Inferred type of {@link ToolCatalogList}. */
export type ToolCatalogList = z.infer<typeof ToolCatalogList>;

/** Body of `PUT /v1/me/tools/:id`. */
export const PutToolDefault = z.object({ includeInNewAgents: z.boolean() }).strict();
/** Inferred type of {@link PutToolDefault}. */
export type PutToolDefault = z.infer<typeof PutToolDefault>;
