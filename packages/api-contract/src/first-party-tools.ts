import type { AgentToolGrant } from './agent-tools.js';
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

export { ROUTINES_DESTINATION } from './first-party-tools-routines.js';
export { SKILLS_DESTINATION } from './first-party-tools-skills.js';

/** Tool ids of the first-party tools every user sees as global catalogue rows. */
export const FIRST_PARTY_TOOL_IDS = [
  'web_fetch',
  'web_search',
  'files',
  'computer',
  'routines',
  'skills',
] as const;

/** Id of one first-party tool. */
export type FirstPartyToolId = (typeof FIRST_PARTY_TOOL_IDS)[number];

/** The allowlist (spec.tools) every agent created by `POST /v1/agents` starts with. */
export const DEFAULT_AGENT_TOOLS: readonly AgentToolGrant[] = [
  { tool_id: 'web_fetch', version: 1, actions: ['fetch'] },
  { tool_id: 'web_search', version: 1, actions: ['search'] },
  { tool_id: 'files', version: 1, actions: ['read', 'write', 'list', 'delete'] },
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
      'ui_tree',
      'screenshot',
      'install_packages',
    ],
  },
  {
    tool_id: 'routines',
    version: 1,
    actions: ['list', 'create', 'update', 'pause', 'resume', 'delete'],
  },
  { tool_id: 'skills', version: 1, actions: ['read'] },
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
/** Destination of the `files` tool: the agent's own shared folder, served in-platform. */
export const FILES_DESTINATION = 'internal:files';

/** Destination of the `computer` tool: the agent's own desktop VM, served in-platform. */
export const COMPUTER_DESTINATION = 'internal:computer';

const WEB_FETCH_SCHEMA: Record<string, unknown> = {
  allowed_domains: ['*'],
  actions: {
    fetch: {
      description:
        'Fetch a web page or text document by URL and return a window of its readable text. ' +
        'Use next_offset to read long pages in pieces.',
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

const FILES_SCHEMA: Record<string, unknown> = {
  allowed_domains: [FILES_DESTINATION],
  actions: {
    read: {
      description:
        "Read a text file from the user's shared root (path starting with '/', e.g. '/report.pdf') or the agent's own folder (any other path).",
      destination: FILES_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              "Starts with '/' for the user's shared root, e.g. '/report.pdf'. Otherwise relative to the agent's folder.",
          },
          offset: {
            type: 'integer',
            minimum: 0,
            description: 'First character to return. Default 0.',
          },
          max_chars: {
            type: 'integer',
            minimum: 1,
            maximum: 8000,
            description: 'Most characters to return. Default 8000.',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    list: {
      description:
        "List files in the user's shared root (prefix starting with '/', e.g. '/' for all of it) or the agent's own folder (any other prefix), 100 per page.",
      destination: FILES_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {
          prefix: {
            type: 'string',
            description:
              "Only list paths starting with this prefix. '/' alone lists the whole shared root.",
          },
          cursor: { type: 'string', description: 'Path after which the page starts.' },
        },
        additionalProperties: false,
      },
    },
    write: {
      description:
        "Create or replace a text file in the agent's own folder. Paths starting with '/' are rejected.",
      destination: FILES_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: "Path relative to the agent's folder. Must not start with '/'.",
          },
          content: { type: 'string', description: 'New UTF-8 text content.' },
          expected_version: {
            type: 'integer',
            minimum: 0,
            description: 'Version the file must currently have; 0 means it must not exist.',
          },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
    delete: {
      description:
        "Delete a file from the agent's own folder. Paths starting with '/' are rejected.",
      destination: FILES_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: "Path relative to the agent's folder. Must not start with '/'.",
          },
          expected_version: {
            type: 'integer',
            minimum: 0,
            description: 'Version the file must currently have.',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
};

/** One `computer` action: input_schema is a strict object over `properties`; all required except `optional`. */
function computerAction(
  description: string,
  properties: Record<string, unknown> = {},
  optional: readonly string[] = [],
): Record<string, unknown> {
  return {
    description,
    destination: COMPUTER_DESTINATION,
    input_schema: {
      type: 'object',
      properties,
      required: Object.keys(properties).filter((k) => !optional.includes(k)),
      additionalProperties: false,
    },
  };
}

/** Debian package name accepted by `install_packages`. */
const PACKAGE_NAME_PATTERN = '^[a-z0-9][a-z0-9+.-]{1,62}$';
/** Most packages one `install_packages` call may name. */
const MAX_INSTALL_PACKAGES = 10;

const COMPUTER_SCHEMA: Record<string, unknown> = {
  allowed_domains: [COMPUTER_DESTINATION],
  actions: {
    move: computerAction('Move the mouse pointer to screen coordinates.', {
      x: { type: 'integer', description: 'Horizontal pixel position.' },
      y: { type: 'integer', description: 'Vertical pixel position.' },
    }),
    click: computerAction(
      'Click a mouse button, optionally at screen coordinates x,y (both required together). Prefer this over move+click.',
      {
        button: { type: 'string', description: 'Mouse button: 1 left, 2 middle, 3 right.' },
        x: { type: 'integer', description: 'Horizontal pixel position; give with y.' },
        y: { type: 'integer', description: 'Vertical pixel position; give with x.' },
      },
      ['x', 'y'],
    ),
    type: computerAction('Type text into the focused window.', {
      text: { type: 'string', description: 'The text to type.' },
    }),
    key: computerAction('Press a key or key combination.', {
      combo: { type: 'string', description: 'Key combination, for example ctrl+l.' },
    }),
    scroll: computerAction('Scroll at the current pointer position.', {
      direction: { type: 'string', description: 'One of up, down, left, right.' },
    }),
    exec: computerAction('Run a shell command in the VM and return its output.', {
      command: { type: 'string', description: 'The shell command to run.' },
      timeout_s: { type: 'integer', description: 'Seconds to wait before the command is stopped.' },
    }),
    ui_tree: computerAction('Return the accessibility tree of the current desktop.'),
    screenshot: computerAction('Capture the screen as an image.'),
    install_packages: computerAction(
      'Install Debian packages (apt) in your VM. Ask the user first; every install needs their approval. Only what the task needs.',
      {
        packages: {
          type: 'array',
          items: { type: 'string', pattern: PACKAGE_NAME_PATTERN },
          minItems: 1,
          maxItems: MAX_INSTALL_PACKAGES,
          uniqueItems: true,
          description: 'Debian package names to install, in order.',
        },
      },
    ),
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
      "Read and list files in the agent's own folder or, for paths starting with '/', the user's shared root (e.g. '/report.pdf'). Write and delete only work in the agent's own folder.",
    schema: FILES_SCHEMA,
    riskClasses: {
      read: 'read',
      list: 'read',
      write: 'write-reversible',
      delete: 'write-irreversible',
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
      'flat numbered list: [n] role "name" = value {states} @x,y,w,h.',
    schema: COMPUTER_SCHEMA,
    riskClasses: {
      move: 'write-reversible',
      click: 'write-reversible',
      type: 'write-reversible',
      key: 'write-reversible',
      scroll: 'write-reversible',
      exec: 'write-reversible',
      ui_tree: 'read',
      screenshot: 'read',
      install_packages: 'write-irreversible',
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
];
