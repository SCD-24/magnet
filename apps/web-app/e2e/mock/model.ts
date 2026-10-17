import { loadModelSelectionFixture } from '@magnet/api-contract/fixtures';
import { SetAgentModelRequest, type ListModelsResponse } from '@magnet/api-contract';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_NO_CONTENT,
  STATUS_OK,
  STATUS_UNPROCESSABLE,
  readBody,
  sendJson,
  type Handler,
} from './http.js';
import { resetFaults } from './faults.js';
import { resetOidc } from './oidc.js';
import { SECOND_AGENT_ID, resetPrefs } from './prefs.js';

type Outcome = 'ok' | 'conflict' | 'eval';
type Catalog = 'ok' | 'empty' | 'large';
type Agents = 'none' | 'one' | 'two';

const OUTCOMES: readonly string[] = ['ok', 'conflict', 'eval'];
const CATALOGS: readonly string[] = ['ok', 'empty', 'large'];
const AGENT_SETS: readonly string[] = ['none', 'one', 'two'];
const LARGE_SIZE = 500;
const LLAMA_SLUGS = [
  'meta-llama/llama-3.1-70b-instruct',
  'meta-llama/llama-3.1-8b-instruct',
  'meta-llama/llama-3.3-70b-instruct',
];
const CONFLICT_VERSION = 5;

const initialAgent = () => loadModelSelectionFixture('set-model.200.json');

let agent = initialAgent();
let outcome: Outcome = 'ok';
let catalog: Catalog = 'ok';
let agents: Agents = 'one';

/** A provider-grouped catalogue of LARGE_SIZE models including openrouter llama slugs. */
function largeCatalog(): ListModelsResponse {
  const base = loadModelSelectionFixture('list-models.ok.json').models;
  const llama = LLAMA_SLUGS.map((slug) => ({
    provider: 'openrouter',
    model: slug,
    display_name: slug.split('/')[1] ?? slug,
    default_for: [],
    context_length: 131072,
  }));
  const filler = Array.from({ length: LARGE_SIZE - base.length - llama.length }, (_, i) => ({
    provider: 'openrouter',
    model: `vendor-${i}/model-${i}`,
    display_name: `Vendor ${i} Model ${i}`,
    default_for: [],
  }));
  return { models: [...base, ...llama, ...filler] };
}

/** The model list served by GET /v1/models (switchable via POST /__mock/seed). */
export function getCatalog(): ListModelsResponse {
  if (catalog === 'large') return largeCatalog();
  return loadModelSelectionFixture(`list-models.${catalog}.json`);
}

function inCatalog(body: SetAgentModelRequest): boolean {
  if (body.model === '') return true;
  return getCatalog().models.some((m) => m.provider === body.provider && m.model === body.model);
}

const SECOND_AGENT = {
  id: SECOND_AGENT_ID,
  handle: 'second-bot',
  status: 'active',
  version: 1,
  model_provider: null,
  model_id: null,
};

/** Whether GET /v1/agents lists the mock agent (switchable via POST /__mock/seed). */
export function hasAgents(): boolean {
  return agents !== 'none';
}

/** The agents served by GET /v1/agents: none, the mock agent, or it plus a second one. */
export function getAgents(): unknown[] {
  if (agents === 'none') return [];
  return agents === 'two' ? [agent, SECOND_AGENT] : [agent];
}

/** The current mock agent (mutable by PUT /model and the control routes). */
export function getAgent(): ReturnType<typeof initialAgent> {
  return agent;
}

function conflict(res: ServerResponse): void {
  const fixture = loadModelSelectionFixture('set-model.409.json');
  const winner = {
    ...fixture.agent,
    version: CONFLICT_VERSION,
    model_provider: 'anthropic',
    model_id: 'claude-sonnet-4',
  };
  agent = { ...agent, ...winner };
  sendJson(res, STATUS_CONFLICT, { ...fixture, agent: winner });
}

function parseRequest(raw: string): SetAgentModelRequest | undefined {
  try {
    const parsed = SetAgentModelRequest.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Handles PUT /v1/agents/:id/model according to the selected outcome.
 * @param req - the request.
 * @param res - the response.
 */
export async function handlePutModel(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = parseRequest(await readBody(req));
  if (!body) {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
  } else if (outcome === 'conflict') {
    conflict(res);
  } else if (outcome === 'eval') {
    const gate = loadModelSelectionFixture('set-model.422-eval-required.json');
    sendJson(res, STATUS_UNPROCESSABLE, gate);
  } else if (!inCatalog(body)) {
    const error = loadModelSelectionFixture('set-model.400-model-not-available.json');
    sendJson(res, STATUS_BAD_REQUEST, error);
  } else {
    const version = (agent.version ?? 0) + 1;
    agent = {
      ...agent,
      version,
      model_provider: body.provider || null,
      model_id: body.model || null,
    };
    sendJson(res, STATUS_OK, agent);
  }
}

async function setOutcome(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parsed = JSON.parse((await readBody(req)) || '{}') as { outcome?: string };
  if (parsed.outcome && OUTCOMES.includes(parsed.outcome)) {
    outcome = parsed.outcome as Outcome;
    res.writeHead(STATUS_NO_CONTENT).end();
  } else {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
  }
}

async function seed(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parsed = JSON.parse((await readBody(req)) || '{}') as {
    models?: string;
    pinned?: boolean;
    agents?: string;
  };
  const badCatalog = parsed.models !== undefined && !CATALOGS.includes(parsed.models);
  const badAgents = parsed.agents !== undefined && !AGENT_SETS.includes(parsed.agents);
  if (badCatalog || badAgents) {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
    return;
  }
  if (parsed.models) catalog = parsed.models as Catalog;
  if (parsed.agents) agents = parsed.agents as Agents;
  if (parsed.pinned === false) agent = loadModelSelectionFixture('unpin.200.json');
  res.writeHead(STATUS_NO_CONTENT).end();
}

/**
 * Test-only control routes: POST /__mock/outcome selects the PUT result, POST /__mock/seed sets the
 * model catalog ({ models: 'ok' | 'empty' | 'large' }), unpins the agent ({ pinned: false })
 * and/or lists no agents or a second one ({ agents: 'none' | 'one' | 'two' }),
 * POST /__mock/reset restores all state.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the controls.
 */
export const handleControl: Handler = (req, res, url) => {
  if (req.method !== 'POST') return false;
  if (url.pathname === '/__mock/outcome') {
    void setOutcome(req, res);
    return true;
  }
  if (url.pathname === '/__mock/seed') {
    void seed(req, res);
    return true;
  }
  if (url.pathname !== '/__mock/reset') return false;
  agent = initialAgent();
  outcome = 'ok';
  catalog = 'ok';
  resetFaults();
  agents = 'one';
  resetPrefs();
  resetOidc();
  res.writeHead(STATUS_NO_CONTENT).end();
  return true;
};
