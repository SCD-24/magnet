import { loadModelSelectionFixture } from '@magnet/api-contract/fixtures';
import { SetAgentModelRequest, type ListModelsResponse } from '@magnet/api-contract';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';
import { resetBootstrap, setBootstrapMode, type BootstrapMode } from './bootstrap.js';
import { resetArchive, serve } from './archive.js';
import { getCreated, resetCreated } from './created.js';
import { resetFaults } from './faults.js';
import { handleHandlePut } from './agentHandle.js';
import { handleProfilePatch } from './profile.js';
import { AGENT_A_ID, AGENT_B_ID, AGENT_C_ID } from './ids.js';
import { resetAudit, sendAfterDelay } from './audit.js';
import { resetOidc } from './oidc.js';
import { resetPrefs } from './prefs.js';
import { resetRooms } from './rooms.js';
import { resetRoutines } from './routines.js';
import { resetTools } from './tools.js';
import { resetAgentTemplates } from './agentTemplates.js';
import { resetSkills } from './skills.js';
import { resetComputer } from './computer.js';
import { resetOverview } from './usage.js';
import { resetWebSearch } from './webSearch.js';
import { resetSharedFiles } from './sharedFiles.js';
import { resetDefaultAgent } from './api.js';
import {
  isSeededAgentMessage,
  resetThread,
  setAgentMessages,
  setPersistThreads,
  setThreadSeeded,
} from './thread.js';
import { resetThreadStore } from './threadStore.js';

type Outcome = 'ok' | 'conflict';
type Catalog = 'ok' | 'empty' | 'large';
type Agents = 'none' | 'one' | 'two' | 'three';

/** Seed values for a brand-new account (no agent yet); see bootstrap.ts. */
const NEW_ACCOUNT: Record<string, BootstrapMode> = { new: 'auto', 'new-failing': 'failing' };

const OUTCOMES: readonly string[] = ['ok', 'conflict'];
const CATALOGS: readonly string[] = ['ok', 'empty', 'large'];
const AGENT_SETS: readonly string[] = ['none', 'one', 'two', 'three', ...Object.keys(NEW_ACCOUNT)];
const LARGE_SIZE = 500;
const LLAMA_SLUGS = [
  'meta-llama/llama-3.1-70b-instruct',
  'meta-llama/llama-3.1-8b-instruct',
  'meta-llama/llama-3.3-70b-instruct',
];
const CONFLICT_VERSION = 5;

const initialAgent = () => loadModelSelectionFixture('set-model.200.json');

/** An agent as served by the mock; agent B has no model class. */
type MockAgent = Omit<ReturnType<typeof initialAgent>, 'modelClass'> & { modelClass?: string };

/** Agent B: unpinned, version 1. */
const initialSecond = (): MockAgent => ({
  id: AGENT_B_ID,
  handle: 'second-bot',
  status: 'active',
  title: 'second-bot',
  description: '',
  instructions: 'Be helpful.',
  version: 1,
  model_provider: null,
  model_id: null,
});

/** Agent C: unpinned, version 1; listed only after POST /__mock/seed { agents: 'three' }. */
const initialThird = (): MockAgent => ({
  ...initialSecond(),
  id: AGENT_C_ID,
  handle: 'qa-bot',
  title: 'QA Engineer',
});

const initialPins = (): Map<string, MockAgent> =>
  new Map([
    [AGENT_A_ID, initialAgent()],
    [AGENT_B_ID, initialSecond()],
    [AGENT_C_ID, initialThird()],
  ]);

/** Model pin state per agent id: a save on one agent never touches another. */
let pins = initialPins();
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

/** The one catalogue model without a reasoning effort setting. */
const NO_EFFORT_MODEL = 'gpt-4o';

/** The model list served by GET /v1/models (switchable via POST /__mock/seed). */
export function getCatalog(): ListModelsResponse {
  if (catalog === 'large') return largeCatalog();
  const { models } = loadModelSelectionFixture(`list-models.${catalog}.json`);
  return { models: models.map((m) => ({ ...m, supports_effort: m.model !== NO_EFFORT_MODEL })) };
}

/** The model an agent runs on: its pinned one, else the default. */
export function effectiveModelOf(agent: Pick<MockAgent, 'model_provider' | 'model_id'>) {
  const { model_provider: provider, model_id: model } = agent;
  if (provider && model) return { provider, model, source: 'agent' };
  return { provider: 'anthropic', model: 'claude-sonnet-4', source: 'default' };
}

/** Stores a changed agent. */
export function saveAgent(agent: MockAgent): void {
  pins.set(agent.id, agent);
}

function inCatalog(body: SetAgentModelRequest): boolean {
  if (body.model === '') return true;
  return getCatalog().models.some((m) => m.provider === body.provider && m.model === body.model);
}

/** The agents served by GET /v1/agents: none, the mock agent, or it plus a second one. */
export function getAgents(): unknown[] {
  return [...seededAgents(), ...getCreated()].flatMap((agent) => serve(agent as MockAgent) ?? []);
}

function seededAgents(): unknown[] {
  if (agents === 'none') return [];
  const first = getAgent();
  if (agents === 'three') return [first, pins.get(AGENT_B_ID), pins.get(AGENT_C_ID)];
  return agents === 'two' ? [first, pins.get(AGENT_B_ID)] : [first];
}

/** Agent A, the fixture agent (mutable by PUT /model and the control routes). */
export function getAgent(): MockAgent {
  return pins.get(AGENT_A_ID) ?? initialAgent();
}

/** The 409 outcome: another writer already pinned Claude Sonnet 4; applies to this agent only. */
function conflict(current: MockAgent): [number, unknown] {
  const fixture = loadModelSelectionFixture('set-model.409.json');
  const winner = {
    ...current,
    version: CONFLICT_VERSION,
    model_provider: 'anthropic',
    model_id: 'claude-sonnet-4',
  };
  pins.set(current.id, winner);
  return [STATUS_CONFLICT, { ...fixture, agent: winner }];
}

function parseRequest(raw: string): SetAgentModelRequest | undefined {
  try {
    const parsed = SetAgentModelRequest.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function resolveSave(
  current: MockAgent,
  body: SetAgentModelRequest | undefined,
): [number, unknown] {
  if (!body) return [STATUS_BAD_REQUEST, { code: 'bad_request' }];
  if (outcome === 'conflict') return conflict(current);
  if (!inCatalog(body)) {
    return [
      STATUS_BAD_REQUEST,
      loadModelSelectionFixture('set-model.400-model-not-available.json'),
    ];
  }
  const next = {
    ...current,
    version: (current.version ?? 0) + 1,
    model_provider: body.provider || null,
    model_id: body.model || null,
  };
  pins.set(current.id, next);
  return [STATUS_OK, next];
}

/** The agent when GET /v1/agents lists it now. */
function listedAgent(agentId: string): MockAgent | undefined {
  const current = pins.get(agentId);
  const secondListed = agents === 'two' || agents === 'three';
  if (agentId === AGENT_B_ID && !secondListed) return undefined;
  if (agentId === AGENT_C_ID && agents !== 'three') return undefined;
  return current;
}

/**
 * Handles PUT /v1/agents/:id/model for one agent according to the selected outcome; only that
 * agent's pin changes, and its response honours the agent's put delay.
 * @param req - the request.
 * @param res - the response.
 * @param agentId - agent named in the path.
 */
export async function handlePutModel(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
): Promise<void> {
  const raw = await readBody(req);
  const current = listedAgent(agentId);
  if (!current) {
    sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
    return;
  }
  const [status, payload] = resolveSave(current, parseRequest(raw));
  sendAfterDelay(res, agentId, status, payload);
}

/**
 * Handles PATCH /v1/agents/:id (see handleProfilePatch in profile.ts) against the stored agent.
 * @param req - the request.
 * @param res - the response.
 * @param agentId - agent named in the path.
 */
export async function handlePatchProfile(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
): Promise<void> {
  await handleProfilePatch<MockAgent>(req, res, listedAgent(agentId), (agent) =>
    pins.set(agent.id, agent),
  );
}

/**
 * Handles PUT /v1/agents/:id/handle (see handleHandlePut in agentHandle.ts) against the stored agent.
 * @param req - the request.
 * @param res - the response.
 * @param agentId - agent named in the path.
 */
export async function handlePutHandle(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
): Promise<void> {
  const others = [...pins.values()].filter((agent) => agent.id !== agentId);
  await handleHandlePut<MockAgent>(
    req,
    res,
    listedAgent(agentId),
    others.map((agent) => agent.handle),
    (agent) => pins.set(agent.id, agent),
  );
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

function invalidSeed(parsed: {
  models?: string;
  agents?: string;
  thread?: boolean | 'full' | 'long';
  agentMessages?: unknown;
}): boolean {
  const messages = parsed.agentMessages;
  return (
    (parsed.models !== undefined && !CATALOGS.includes(parsed.models)) ||
    (parsed.agents !== undefined && !AGENT_SETS.includes(parsed.agents)) ||
    (parsed.thread !== undefined &&
      typeof parsed.thread !== 'boolean' &&
      parsed.thread !== 'full' &&
      parsed.thread !== 'long') ||
    (messages !== undefined && !(Array.isArray(messages) && messages.every(isSeededAgentMessage)))
  );
}

function applyAgents(set: string): void {
  const mode = NEW_ACCOUNT[set];
  setBootstrapMode(mode ?? 'off');
  agents = mode === undefined ? (set as Agents) : 'none';
}

function applyBasics(parsed: { models?: string; pinned?: boolean; agents?: string }): void {
  if (parsed.models) catalog = parsed.models as Catalog;
  if (parsed.agents) applyAgents(parsed.agents);
  if (parsed.pinned === false) pins.set(AGENT_A_ID, loadModelSelectionFixture('unpin.200.json'));
}

async function seed(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parsed = JSON.parse((await readBody(req)) || '{}') as {
    models?: string;
    pinned?: boolean;
    agents?: string;
    thread?: boolean | 'full' | 'long';
    agentMessages?: unknown;
    persistThreads?: boolean;
  };
  const messages = parsed.agentMessages;
  if (invalidSeed(parsed)) {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
    return;
  }
  applyBasics(parsed);
  if (parsed.thread !== undefined) setThreadSeeded(parsed.thread);
  if (parsed.persistThreads !== undefined) setPersistThreads(parsed.persistThreads);
  if (messages !== undefined) setAgentMessages(messages as Parameters<typeof setAgentMessages>[0]);
  res.writeHead(STATUS_NO_CONTENT).end();
}

function resetAll(): void {
  pins = initialPins();
  outcome = 'ok';
  catalog = 'ok';
  agents = 'one';
  for (const reset of [
    resetFaults,
    resetCreated,
    resetArchive,
    resetBootstrap,
    resetPrefs,
    resetRooms,
    resetSharedFiles,
    resetRoutines,
    resetTools,
    resetAgentTemplates,
    resetComputer,
    resetOverview,
    resetWebSearch,
    resetDefaultAgent,
  ]) {
    reset();
  }
  for (const reset of [resetAudit, resetThread, resetThreadStore, resetOidc, resetSkills]) reset();
}

/**
 * Test-only control routes: POST /__mock/outcome selects the PUT result, POST /__mock/seed sets the
 * model catalog ({ models: 'ok' | 'empty' | 'large' }), unpins the agent ({ pinned: false })
 * and/or lists no agents or a second or third one ({ agents: 'none' | 'one' | 'two' | 'three' }) or a brand-new
 * account whose first agent is created on GET /v1/me ('new') or only by a retry of
 * POST /v1/agents:bootstrap ('new-failing', see bootstrap.ts), and/or seeds the
 * fixture thread's pending approval ({ thread: true }) or that approval plus the full fixture
 * thread history ({ thread: 'full' }, see thread.ts), and/or the agent messages thread history
 * serves ({ agentMessages: [{ fixture?, ...fields }] }, see thread.ts), and/or makes sent
 * messages and their replies persist as thread history ({ persistThreads: true }, see thread.ts),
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
  resetAll();
  res.writeHead(STATUS_NO_CONTENT).end();
  return true;
};
