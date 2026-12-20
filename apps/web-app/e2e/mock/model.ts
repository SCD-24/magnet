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

type MockAgent = Omit<ReturnType<typeof initialAgent>, 'modelClass'> & { modelClass?: string };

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

let pins = initialPins();
let outcome: Outcome = 'ok';
let catalog: Catalog = 'ok';
let agents: Agents = 'one';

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

const NO_EFFORT_MODEL = 'gpt-4o';

export function getCatalog(): ListModelsResponse {
  if (catalog === 'large') return largeCatalog();
  const { models } = loadModelSelectionFixture(`list-models.${catalog}.json`);
  return { models: models.map((m) => ({ ...m, supports_effort: m.model !== NO_EFFORT_MODEL })) };
}

export function effectiveModelOf(agent: Pick<MockAgent, 'model_provider' | 'model_id'>) {
  const { model_provider: provider, model_id: model } = agent;
  if (provider && model) return { provider, model, source: 'agent' };
  return { provider: 'anthropic', model: 'claude-sonnet-4', source: 'default' };
}

export function saveAgent(agent: MockAgent): void {
  pins.set(agent.id, agent);
}

function inCatalog(body: SetAgentModelRequest): boolean {
  if (body.model === '') return true;
  return getCatalog().models.some((m) => m.provider === body.provider && m.model === body.model);
}

export function getAgents(): unknown[] {
  return [...seededAgents(), ...getCreated()].flatMap((agent) => serve(agent as MockAgent) ?? []);
}

function seededAgents(): unknown[] {
  if (agents === 'none') return [];
  const first = getAgent();
  if (agents === 'three') return [first, pins.get(AGENT_B_ID), pins.get(AGENT_C_ID)];
  return agents === 'two' ? [first, pins.get(AGENT_B_ID)] : [first];
}

export function getAgent(): MockAgent {
  return pins.get(AGENT_A_ID) ?? initialAgent();
}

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

function listedAgent(agentId: string): MockAgent | undefined {
  const current = pins.get(agentId);
  const secondListed = agents === 'two' || agents === 'three';
  if (agentId === AGENT_B_ID && !secondListed) return undefined;
  if (agentId === AGENT_C_ID && agents !== 'three') return undefined;
  return current;
}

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

export async function handlePatchProfile(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
): Promise<void> {
  await handleProfilePatch<MockAgent>(req, res, listedAgent(agentId), (agent) =>
    pins.set(agent.id, agent),
  );
}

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
