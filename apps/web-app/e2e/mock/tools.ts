import {
  DEFAULT_AGENT_TOOLS,
  FIRST_PARTY_TOOL_SEEDS,
  type FirstPartyToolSeed,
} from '@magnet/api-contract';
import { SETUP_ONLY_TOOL_IDS } from '@magnet/api-contract/setups';
import {
  PutToolDefault,
  TOOL_DISPLAY_NAMES,
  type ToolCatalogEntry,
} from '@magnet/api-contract/tool-catalog';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  STATUS_BAD_REQUEST,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  readBody,
  sendJson,
} from './http.js';

const TOOLS_PATH = '/v1/me/tools';
const TOOL_PATH = /^\/v1\/me\/tools\/([^/]+)$/;

/** The seeds new agents may get: every first-party tool but the setup-only ones. */
const LISTED_SEEDS = FIRST_PARTY_TOOL_SEEDS.filter(
  (seed) => !(SETUP_ONLY_TOOL_IDS as readonly string[]).includes(seed.id),
);

/** The user's saved include choices by tool id; a tool without one follows its default. */
let overrides = new Map<string, boolean>();

/** Forgets every saved choice, so each tool follows its default again. */
export function resetTools(): void {
  overrides = new Map();
}

/** The seed's actions with their descriptions and risk classes, as the platform API lists them. */
function actionsOf(seed: FirstPartyToolSeed): ToolCatalogEntry['actions'] {
  const actions = (seed.schema['actions'] ?? {}) as Record<string, { description?: string }>;
  return Object.entries(actions).map(([name, action]) => ({
    name,
    description: action.description ?? '',
    risk: seed.riskClasses[name] as ToolCatalogEntry['actions'][number]['risk'],
  }));
}

/** Whether the tool is on for a new agent with no saved choice: only DEFAULT_AGENT_TOOLS, as the API. */
function isDefault(seed: FirstPartyToolSeed): boolean {
  return DEFAULT_AGENT_TOOLS.some((t) => t.tool_id === seed.id);
}

function entryOf(seed: FirstPartyToolSeed): ToolCatalogEntry {
  return {
    id: seed.id,
    name: seed.name,
    displayName: TOOL_DISPLAY_NAMES[seed.id],
    description: seed.description,
    actions: actionsOf(seed),
    includeInNewAgents: overrides.get(seed.id) ?? isDefault(seed),
    default: isDefault(seed),
  };
}

function seedOf(id: string): FirstPartyToolSeed | undefined {
  return LISTED_SEEDS.find((seed) => seed.id === id);
}

async function put(req: IncomingMessage, res: ServerResponse, seed: FirstPartyToolSeed) {
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    body = undefined;
  }
  const parsed = PutToolDefault.safeParse(body);
  if (!parsed.success) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_argument' });
  overrides.set(seed.id, parsed.data.includeInNewAgents);
  sendJson(res, STATUS_OK, entryOf(seed));
}

/**
 * Serves GET /v1/me/tools, PUT /v1/me/tools/:id (stores the choice) and DELETE /v1/me/tools/:id
 * (clears it, 204). A tool is on by default only when DEFAULT_AGENT_TOOLS holds it, as the API.
 * @param req - the request.
 * @param res - the response.
 * @param pathname - request path.
 * @returns true when the route belongs to the tool defaults.
 */
export function handleTools(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (pathname === TOOLS_PATH && req.method === 'GET') {
    sendJson(res, STATUS_OK, { tools: LISTED_SEEDS.map(entryOf) });
    return true;
  }
  const hit = TOOL_PATH.exec(pathname);
  if (!hit || (req.method !== 'PUT' && req.method !== 'DELETE')) return false;
  const seed = seedOf(decodeURIComponent(hit[1] as string));
  if (!seed) sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  else if (req.method === 'PUT') void put(req, res, seed);
  else {
    overrides.delete(seed.id);
    res.writeHead(STATUS_NO_CONTENT).end();
  }
  return true;
}
