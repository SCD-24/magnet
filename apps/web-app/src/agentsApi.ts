import {
  AgentBudget,
  AgentBudgetDefault,
  AgentDelegatesResponse,
  AgentDetail,
  AgentUsage,
  Agent as ContractAgent,
  AgentToolGrant,
  GetAgentToolsResponse,
  PutAgentBudget,
  PutAgentBudgetDefault,
  PutAgentDelegatesRequest,
  PutAgentToolsRequest,
  PutAgentToolsResponse,
  RenameAgentHandle,
  SetDefaultAgentRequest,
  SetDefaultAgentResponse,
  StaleModelSelectionBody,
  UpdateAgentProfile,
} from '@magnet/api-contract';
import { ApiError, send, type Agent, type AgentBootstrapStatus, type ApiConfig } from './api';

const HTTP_CONFLICT = 409;

export interface BootstrapResult {
  status: AgentBootstrapStatus;
  agentId: string | null;
}

export type NewAgentRole = 'coordinator' | 'dev' | 'design' | 'qa' | 'pm' | 'custom';

interface CreateAgentFields {
  handle: string;
  title?: string;
  provider?: string;
  model?: string;
}

export type CreateAgentInput = CreateAgentFields &
  ({ role: NewAgentRole; template?: never } | { template: string; role?: never });

export type ProfilePatch = Partial<Pick<Agent, 'title' | 'description' | 'instructions'>>;

export class ProfileConflictError extends Error {
  readonly agent: Agent;

  constructor(agent: Agent) {
    super('agent profile version conflict');
    this.name = 'ProfileConflictError';
    this.agent = agent;
  }
}

export class BudgetConflictError<T> extends Error {
  readonly budget: T;

  constructor(budget: T) {
    super('budget version conflict');
    this.name = 'BudgetConflictError';
    this.budget = budget;
  }
}

export interface AgentUsageRange {
  from?: string;
  to?: string;
}

export interface AgentsApi {
  createAgent(input: CreateAgentInput): Promise<Agent>;
  bootstrapAgent(): Promise<BootstrapResult>;
  getAgentDetail(agentId: string): Promise<AgentDetail>;
  getAgentUsage(agentId: string, range?: AgentUsageRange): Promise<AgentUsage>;
  getAgentTools(agentId: string): Promise<GetAgentToolsResponse>;
  putAgentTools(
    agentId: string,
    tools: readonly AgentToolGrant[],
    expectedVersion: number,
    acknowledge?: boolean,
  ): Promise<PutAgentToolsResponse>;
  getAgentDelegates(agentId: string): Promise<AgentDelegatesResponse>;
  putAgentDelegates(
    agentId: string,
    targetIds: readonly string[],
    expectedVersion: number,
  ): Promise<AgentDelegatesResponse>;
  archiveAgent(agentId: string, expectedVersion: number): Promise<Agent>;
  unarchiveAgent(agentId: string, expectedVersion: number): Promise<Agent>;
  setDefaultAgent(agentId: string): Promise<SetDefaultAgentResponse>;
  deleteAgentPermanently(agentId: string): Promise<void>;
  updateAgentProfile(agentId: string, expectedVersion: number, patch: ProfilePatch): Promise<Agent>;
  renameAgentHandle(agentId: string, handle: string): Promise<Agent>;
  getAgentBudget(agentId: string): Promise<AgentBudget>;
  putAgentBudget(agentId: string, body: PutAgentBudget): Promise<AgentBudget>;
  deleteAgentBudget(agentId: string): Promise<void>;
  getAgentBudgetDefault(): Promise<AgentBudgetDefault>;
  putAgentBudgetDefault(body: PutAgentBudgetDefault): Promise<AgentBudgetDefault>;
  deleteAgentBudgetDefault(): Promise<void>;
}

export function asConflict(err: unknown): unknown {
  if (err instanceof ApiError && err.status === HTTP_CONFLICT) {
    const stale = StaleModelSelectionBody.safeParse(err.body);
    if (stale.success) return new ProfileConflictError(stale.data.agent);
  }
  return err;
}

async function putBudget<T>(
  config: ApiConfig,
  url: string,
  body: unknown,
  schema: { parse: (value: unknown) => T },
): Promise<T> {
  try {
    return schema.parse(await send<unknown>(config, url, body, 'PUT'));
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== HTTP_CONFLICT) throw err;
    const current = (err.body as { budget?: unknown } | null)?.budget;
    if (err.reason !== 'version_conflict' || current === undefined) throw err;
    throw new BudgetConflictError(schema.parse(current));
  }
}

function agentBudgetApi(
  config: ApiConfig,
): Pick<AgentsApi, 'getAgentBudget' | 'putAgentBudget' | 'deleteAgentBudget'> {
  const budgetUrl = (agentId: string): string => agentUrl(config.apiUrl, agentId, '/budget');
  return {
    getAgentBudget: async (agentId) =>
      AgentBudget.parse(await send<unknown>(config, budgetUrl(agentId))),
    putAgentBudget: async (agentId, body) =>
      putBudget(config, budgetUrl(agentId), PutAgentBudget.parse(body), AgentBudget),
    deleteAgentBudget: async (agentId) => {
      await send<unknown>(config, budgetUrl(agentId), undefined, 'DELETE');
    },
  };
}

function defaultBudgetApi(
  config: ApiConfig,
): Pick<AgentsApi, 'getAgentBudgetDefault' | 'putAgentBudgetDefault' | 'deleteAgentBudgetDefault'> {
  const defaultUrl = `${config.apiUrl}/v1/me/agent-budget-default`;
  return {
    getAgentBudgetDefault: async () =>
      AgentBudgetDefault.parse(await send<unknown>(config, defaultUrl)),
    putAgentBudgetDefault: async (body) =>
      putBudget(config, defaultUrl, PutAgentBudgetDefault.parse(body), AgentBudgetDefault),
    deleteAgentBudgetDefault: async () => {
      await send<unknown>(config, defaultUrl, undefined, 'DELETE');
    },
  };
}

async function patchProfile(
  config: ApiConfig,
  agentId: string,
  request: UpdateAgentProfile,
): Promise<Agent> {
  try {
    const url = agentUrl(config.apiUrl, agentId);
    return ContractAgent.parse(await send<unknown>(config, url, request, 'PATCH'));
  } catch (err) {
    throw asConflict(err);
  }
}

function versionQuery(expectedVersion: number): string {
  return `?expected_version=${String(expectedVersion)}`;
}

async function archive(config: ApiConfig, agentId: string, version: number): Promise<Agent> {
  const url = agentUrl(config.apiUrl, agentId);
  try {
    await send<unknown>(config, `${url}${versionQuery(version)}`, undefined, 'DELETE');
  } catch (err) {
    throw asConflict(err);
  }
  return ContractAgent.parse(await send<unknown>(config, url));
}

async function unarchive(config: ApiConfig, agentId: string, version: number): Promise<Agent> {
  const url = agentUrl(config.apiUrl, agentId, `:unarchive${versionQuery(version)}`);
  try {
    return ContractAgent.parse(await send<unknown>(config, url, {}, 'POST'));
  } catch (err) {
    throw asConflict(err);
  }
}

async function setDefault(config: ApiConfig, agentId: string): Promise<SetDefaultAgentResponse> {
  const body = SetDefaultAgentRequest.parse({ agentId });
  const url = `${config.apiUrl}/v1/me/default-agent`;
  return SetDefaultAgentResponse.parse(await send<unknown>(config, url, body, 'PUT'));
}

async function deletePermanently(config: ApiConfig, agentId: string): Promise<void> {
  const url = agentUrl(config.apiUrl, agentId, '/permanent');
  await send<unknown>(config, url, undefined, 'DELETE');
}

function agentUrl(base: string, agentId: string, suffix = ''): string {
  return `${base}/v1/agents/${encodeURIComponent(agentId)}${suffix}`;
}

async function renameHandle(config: ApiConfig, agentId: string, handle: string): Promise<Agent> {
  const request = RenameAgentHandle.parse({ handle });
  const url = agentUrl(config.apiUrl, agentId, '/handle');
  return ContractAgent.parse(await send<unknown>(config, url, request, 'PUT'));
}

async function getTools(config: ApiConfig, url: string): Promise<GetAgentToolsResponse> {
  return GetAgentToolsResponse.parse(await send<unknown>(config, url));
}

async function putTools(
  config: ApiConfig,
  agentId: string,
  tools: readonly AgentToolGrant[],
  expectedVersion: number,
  acknowledge?: boolean,
): Promise<PutAgentToolsResponse> {
  const request = PutAgentToolsRequest.parse({
    tools,
    expected_version: expectedVersion,
    ...(acknowledge === undefined ? {} : { acknowledge }),
  });
  const url = agentUrl(config.apiUrl, agentId, '/tools');
  return PutAgentToolsResponse.parse(await send<unknown>(config, url, request, 'PUT'));
}

async function getDelegates(config: ApiConfig, agentId: string): Promise<AgentDelegatesResponse> {
  const url = agentUrl(config.apiUrl, agentId, '/delegates');
  return AgentDelegatesResponse.parse(await send<unknown>(config, url));
}

async function putDelegates(
  config: ApiConfig,
  agentId: string,
  targetIds: readonly string[],
  expectedVersion: number,
): Promise<AgentDelegatesResponse> {
  const request = PutAgentDelegatesRequest.parse({
    expected_version: expectedVersion,
    can_delegate_to: targetIds,
  });
  const url = agentUrl(config.apiUrl, agentId, '/delegates');
  try {
    return AgentDelegatesResponse.parse(await send<unknown>(config, url, request, 'PUT'));
  } catch (err) {
    throw asConflict(err);
  }
}

async function updateProfile(
  config: ApiConfig,
  agentId: string,
  expectedVersion: number,
  patch: ProfilePatch,
): Promise<Agent> {
  const { title, description, instructions } = patch;
  const request = UpdateAgentProfile.parse({
    expected_version: expectedVersion,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(instructions === undefined ? {} : { instructions }),
  });
  return await patchProfile(config, agentId, request);
}

export function agentsApi(config: ApiConfig): AgentsApi {
  const base = config.apiUrl;
  return {
    createAgent: (input) => send<Agent>(config, `${base}/v1/agents`, input),
    bootstrapAgent: () => send<BootstrapResult>(config, `${base}/v1/agents:bootstrap`, {}),
    getAgentDetail: async (agentId) =>
      AgentDetail.parse(await send<unknown>(config, agentUrl(base, agentId))),
    getAgentTools: (agentId) => getTools(config, agentUrl(base, agentId, '/tools')),
    putAgentTools: (agentId, tools, version, acknowledge) =>
      putTools(config, agentId, tools, version, acknowledge),
    getAgentDelegates: (agentId) => getDelegates(config, agentId),
    putAgentDelegates: (agentId, targetIds, version) =>
      putDelegates(config, agentId, targetIds, version),
    getAgentUsage: async (agentId, range) => {
      const params = new URLSearchParams();
      if (range?.from) params.set('from', range.from);
      if (range?.to) params.set('to', range.to);
      const suffix = params.size > 0 ? `/usage?${params.toString()}` : '/usage';
      return AgentUsage.parse(await send<unknown>(config, agentUrl(base, agentId, suffix)));
    },
    archiveAgent: (agentId, expectedVersion) => archive(config, agentId, expectedVersion),
    unarchiveAgent: (agentId, expectedVersion) => unarchive(config, agentId, expectedVersion),
    setDefaultAgent: (agentId) => setDefault(config, agentId),
    deleteAgentPermanently: (agentId) => deletePermanently(config, agentId),
    updateAgentProfile: (agentId, version, patch) => updateProfile(config, agentId, version, patch),
    renameAgentHandle: (agentId, handle) => renameHandle(config, agentId, handle),
    ...agentBudgetApi(config),
    ...defaultBudgetApi(config),
  };
}
