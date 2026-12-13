import type { AgentToolGrant } from './agent-tools.js';
import { FILES_SCHEMA } from './first-party-files.js';
import { COMPUTER_SCHEMA } from './first-party-tools-computer.js';
import {
  ROUTINES_DESCRIPTION,
  ROUTINES_RISK_CLASSES,
  ROUTINES_SCHEMA,
} from './first-party-tools-routines.js';

import {
  SKILLS_DESCRIPTION,
  SKILLS_RISK_CLASSES,
  SKILLS_SCHEMA,
} from './first-party-tools-skills.js';

import { ROOMS_DESCRIPTION, ROOMS_RISK_CLASSES, ROOMS_SCHEMA } from './first-party-tools-rooms.js';

import {
  SECRETS_DESCRIPTION,
  SECRETS_RISK_CLASSES,
  SECRETS_SCHEMA,
} from './first-party-tools-secrets.js';

import { PLAN_DESCRIPTION, PLAN_RISK_CLASSES, PLAN_SCHEMA } from './first-party-tools-plan.js';

import {
  MEMORY_DESCRIPTION,
  MEMORY_RISK_CLASSES,
  MEMORY_SCHEMA,
} from './first-party-tools-memory.js';

import { LINKEDIN_JOBS_SCHEMA, RESOLVE_LINK_SCHEMA } from './first-party-tools-web-reach.js';

import {
  ASK_USER_DESCRIPTION,
  ASK_USER_RISK_CLASSES,
  ASK_USER_SCHEMA,
} from './first-party-tools-ask-user.js';

import {
  WORK_ITEM_DESCRIPTION,
  WORK_ITEM_RISK_CLASSES,
  WORK_ITEM_SCHEMA,
} from './first-party-tools-work-item.js';

export { FILES_DESTINATION } from './first-party-files.js';
export { COMPUTER_DESTINATION } from './first-party-tools-computer.js';
export { ROUTINES_DESTINATION } from './first-party-tools-routines.js';
export { SKILLS_DESTINATION } from './first-party-tools-skills.js';
export { SECRETS_DESTINATION, SECRETS_SEND_TOOL_REF } from './first-party-tools-secrets.js';
export {
  ROOMS_DESTINATION,
  ROOMS_POST_MAX_CHARS,
  ROOMS_READ_DEFAULT_LIMIT,
  ROOMS_READ_MAX_LIMIT,
} from './first-party-tools-rooms.js';

/** Tool ids of the first-party tools every user sees as global catalogue rows. */
export const FIRST_PARTY_TOOL_IDS = [
  'web_fetch',
  'web_search',
  'files',
  'computer',
  'routines',
  'skills',
  'secrets',
  'rooms',
  'plan',
  'memory',
  'resolve_link',
  'linkedin_jobs',
  'ask_user',
  'work_item',
] as const;

/** Id of one first-party tool. */
export type FirstPartyToolId = (typeof FIRST_PARTY_TOOL_IDS)[number];

/**
 * First-party tools that are not in DEFAULT_AGENT_TOOLS but that a user may switch on for one
 * agent (the grant `effectiveToolGrants` gives a new agent that opted in). A per-agent switch
 * looks its grant up here as well as in DEFAULT_AGENT_TOOLS.
 */
export const OPT_IN_AGENT_TOOLS: readonly AgentToolGrant[] = [
  { tool_id: 'ask_user', version: 1, actions: ['ask'] },
];

/** The allowlist (spec.tools) every agent created by `POST /v1/agents` starts with. */
export const DEFAULT_AGENT_TOOLS: readonly AgentToolGrant[] = [
  { tool_id: 'web_fetch', version: 1, actions: ['fetch'] },
  { tool_id: 'web_search', version: 1, actions: ['search'] },
  {
    tool_id: 'files',
    version: 1,
    actions: ['read', 'view', 'write', 'list', 'delete', 'grep', 'glob', 'edit'],
  },
  {
    tool_id: 'computer',
    version: 1,
    actions: [
      'move',
      'click',
      'type',
      'key',
      'scroll',
      'exec',
      'exec_root',
      'wait_for',
      'set_value',
      'ui_tree',
      'screenshot',
      'install_packages',
      'start_program',
      'list_programs',
      'program_logs',
      'stop_program',
      'keep_program_awake',
      'wake_when',
      'list_wakes',
      'cancel_wake',
      'read_page',
    ],
  },
  {
    tool_id: 'routines',
    version: 1,
    actions: ['list', 'create', 'update', 'pause', 'resume', 'delete'],
  },
  { tool_id: 'skills', version: 1, actions: ['read', 'propose'] },
  { tool_id: 'secrets', version: 1, actions: ['request', 'list', 'send'] },
  { tool_id: 'rooms', version: 1, actions: ['list', 'read', 'post'] },
  { tool_id: 'memory', version: 1, actions: ['search'] },
  {
    tool_id: 'work_item',
    version: 1,
    actions: ['create', 'show', 'list', 'fact', 'state', 'handoff', 'update'],
  },
  { tool_id: 'resolve_link', version: 1, actions: ['resolve'] },
  { tool_id: 'linkedin_jobs', version: 1, actions: ['search', 'read'] },
];

/** One seeded catalogue row (tools.tool plus its version 1 in tools.tool_version). */
export interface FirstPartyToolSeed {
  /** tools.tool.id and tools.tool_version.tool_id. */
  id: FirstPartyToolId;
  /** tools.tool.name: the model-facing slug (`<name>__<action>`). */
  name: string;
  /** tools.tool.kind. */
  kind: 'builtin';
  /** tools.tool_version.description. */
  description: string;
  /** tools.tool_version.schema. */
  schema: Record<string, unknown>;
  /** tools.tool_version.risk_classes: action -> risk class. */
  riskClasses: Record<string, string>;
}

/** Web search API endpoint the `web_search` tool is bound to. */
export const WEB_SEARCH_DESTINATION = 'https://api.search.brave.com/res/v1/web/search';
/** Credential handle of the user's web search API key. */
export const WEB_SEARCH_CREDENTIAL_HANDLE = 'web-search';
const WEB_FETCH_SCHEMA: Record<string, unknown> = {
  allowed_domains: ['*'],
  actions: {
    fetch: {
      description:
        'Fetch a web page or text document by URL and return a window of its readable text. ' +
        'Use next_offset to read long pages in pieces. For a large JSON reply, json_path selects ' +
        'only the parts you need before paging (the result is still untrusted page data).',
      destination_arg: 'url',
      max_redirects: 3,
      input_schema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Absolute http or https URL to fetch.' },
          offset: {
            type: 'integer',
            minimum: 0,
            description: 'First character of the text to return. Default 0.',
          },
          max_chars: {
            type: 'integer',
            minimum: 1,
            maximum: 8000,
            description: 'Most characters to return. Default 6000.',
          },
          json_path: {
            type: 'string',
            maxLength: 200,
            description:
              'Only for a JSON body: select part of it. Keys a.b, indices [0], [*] for every ' +
              'element, and a last .{key1,key2} to keep only those keys, e.g. ' +
              'items[*].{number,title}. offset and max_chars then page the selected text.',
          },
        },
        required: ['url'],
        additionalProperties: false,
      },
    },
  },
};

const WEB_SEARCH_SCHEMA: Record<string, unknown> = {
  allowed_domains: ['api.search.brave.com'],
  actions: {
    search: {
      description: 'Search the web and return result titles, URLs and short snippets.',
      destination: WEB_SEARCH_DESTINATION,
      credential_handle: WEB_SEARCH_CREDENTIAL_HANDLE,
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The search query.' },
          count: {
            type: 'integer',
            minimum: 1,
            maximum: 10,
            description: 'Number of results to return. Default 10.',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
};

/**
 * The rows migration 0056 seeds. A DB test asserts the migration equals this list, so the
 * executors, the guard and the migration cannot drift apart.
 */
export const FIRST_PARTY_TOOL_SEEDS: readonly FirstPartyToolSeed[] = [
  {
    id: 'web_fetch',
    name: 'web',
    kind: 'builtin',
    description: 'Fetch web pages and text documents.',
    schema: WEB_FETCH_SCHEMA,
    riskClasses: { fetch: 'read' },
  },
  {
    id: 'web_search',
    name: 'web',
    kind: 'builtin',
    description: 'Search the web.',
    schema: WEB_SEARCH_SCHEMA,
    riskClasses: { search: 'read' },
  },
  {
    id: 'files',
    name: 'files',
    kind: 'builtin',
    description:
      "Read and list files in the agent's own folder or, for paths starting with '/', the user's shared root (e.g. '/report.pdf'). View opens a file the user attached to a message. Write, edit and delete accept a path starting with '/' only under '/rooms/<roomId>/' of rooms you belong to. A path starting with '~/' is a file in your computer's home folder (for example a repository checkout); view does not take '~/' paths. For repository work (builds, tests, git, many files) use the computer tool's exec action; files is for single files.",
    schema: FILES_SCHEMA,
    riskClasses: {
      read: 'read',
      view: 'read',
      list: 'read',
      write: 'write-reversible',
      delete: 'write-irreversible',
      grep: 'read',
      glob: 'read',
      edit: 'write-reversible',
    },
  },
  {
    id: 'computer',
    name: 'computer',
    kind: 'builtin',
    description:
      'You have your own Linux desktop VM. Prefer exec and ui_tree to act and read state; ' +
      'use screenshot to see the screen or verify an outcome. Use move, click, type, key and ' +
      'scroll only when exec cannot do it. Use ui_tree first and click at the center of an ' +
      "element's bounds; take screenshots only to verify visually. ui_tree returns a compact " +
      'flat numbered list: [n] role "name" = value {states} @x,y,w,h. move, click, type, key, ' +
      'scroll and set_value return JSON {changed, focused}: changed says whether the screen ' +
      'changed (null when unknown); focused is the focused element {window_title, role, name, ' +
      'value?} or null. wait_for returns JSON {found, waited_ms, match?}. exec stops when its ' +
      'command ends; use start_program for a server or daemon that must keep running, then ' +
      'list_programs, program_logs and stop_program; keep_program_awake answers the check that asks whether a program started with keep_awake_minutes still needs the VM awake. ' +
      'wake_when asks to be woken later with a note, at a timeout or when a program stops; ' +
      'list_wakes and cancel_wake manage pending wakes. exec_root runs a command as root, only ' +
      'when the user has allowed root for you; use it only for system changes exec cannot make. ' +
      'exec takes cwd, safe and net options; run_job runs one bounded command in the background.',
    schema: COMPUTER_SCHEMA,
    riskClasses: {
      move: 'write-reversible',
      click: 'write-reversible',
      type: 'write-reversible',
      key: 'write-reversible',
      scroll: 'write-reversible',
      exec: 'write-reversible',
      exec_root: 'write-irreversible',
      wait_for: 'read',
      set_value: 'write-reversible',
      ui_tree: 'read',
      screenshot: 'read',
      install_packages: 'write-irreversible',
      // Irreversible: a reversible computer write skips the judge and the taint ask.
      start_program: 'write-irreversible',
      list_programs: 'read',
      program_logs: 'read',
      stop_program: 'write-reversible',
      // Reversible, not irreversible: the check-in runs unattended and the Guard blocks irreversible actions there.
      keep_program_awake: 'write-reversible',
      // Reversible for the same reason: a woken task runs unattended and must be able to re-arm.
      wake_when: 'write-reversible',
      list_wakes: 'read',
      cancel_wake: 'write-reversible',
      // Reversible: bounded, no secrets, and allowed in unattended runs.
      run_job: 'write-reversible',
      read_page: 'read',
    },
  },
  {
    id: 'routines',
    name: 'routines',
    kind: 'builtin',
    description: ROUTINES_DESCRIPTION,
    schema: ROUTINES_SCHEMA,
    riskClasses: ROUTINES_RISK_CLASSES,
  },
  {
    id: 'skills',
    name: 'skills',
    kind: 'builtin',
    description: SKILLS_DESCRIPTION,
    schema: SKILLS_SCHEMA,
    riskClasses: SKILLS_RISK_CLASSES,
  },
  {
    id: 'secrets',
    name: 'secrets',
    kind: 'builtin',
    description: SECRETS_DESCRIPTION,
    schema: SECRETS_SCHEMA,
    riskClasses: SECRETS_RISK_CLASSES,
  },
  {
    id: 'rooms',
    name: 'rooms',
    kind: 'builtin',
    description: ROOMS_DESCRIPTION,
    schema: ROOMS_SCHEMA,
    riskClasses: ROOMS_RISK_CLASSES,
  },
  {
    id: 'plan',
    name: 'plan',
    kind: 'builtin',
    description: PLAN_DESCRIPTION,
    schema: PLAN_SCHEMA,
    riskClasses: PLAN_RISK_CLASSES,
  },
  {
    id: 'memory',
    name: 'memory',
    kind: 'builtin',
    description: MEMORY_DESCRIPTION,
    schema: MEMORY_SCHEMA,
    riskClasses: MEMORY_RISK_CLASSES,
  },
  {
    id: 'resolve_link',
    name: 'resolve_link',
    kind: 'builtin',
    description: 'Resolve a URL to its final target without following cross-host redirects.',
    schema: RESOLVE_LINK_SCHEMA,
    riskClasses: { resolve: 'read' },
  },
  {
    id: 'linkedin_jobs',
    name: 'linkedin_jobs',
    kind: 'builtin',
    description: 'Search and read public LinkedIn job postings.',
    schema: LINKEDIN_JOBS_SCHEMA,
    riskClasses: { search: 'read', read: 'read' },
  },
  {
    id: 'ask_user',
    name: 'ask_user',
    kind: 'builtin',
    description: ASK_USER_DESCRIPTION,
    schema: ASK_USER_SCHEMA,
    riskClasses: ASK_USER_RISK_CLASSES,
  },
  {
    id: 'work_item',
    name: 'work_item',
    kind: 'builtin',
    description: WORK_ITEM_DESCRIPTION,
    schema: WORK_ITEM_SCHEMA,
    riskClasses: WORK_ITEM_RISK_CLASSES,
  },
];
