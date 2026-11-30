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

/** Result of POST /v1/agents:bootstrap (an error response when it could not run). */
export interface BootstrapResult {
  status: AgentBootstrapStatus;
  agentId: string | null;
}

/** Role template of a new agent. */
export type NewAgentRole = 'coordinator' | 'dev' | 'design' | 'qa' | 'pm' | 'custom';

/** Fields of POST /v1/agents besides what it starts from. */
interface CreateAgentFields {
  handle: string;
  title?: string;
  provider?: string;
  model?: string;
}

/**
 * Body of POST /v1/agents: exactly one of `role` or `template` (an agent definition key);
 * provider and model go together or are both omitted.
 */
export type CreateAgentInput = CreateAgentFields &
  ({ role: NewAgentRole; template?: never } | { template: string; role?: never });

/** Profile fields to change; send only what differs (`description` may be empty to clear it). */
export type ProfilePatch = Partial<Pick<Agent, 'title' | 'description' | 'instructions'>>;

/** PATCH /v1/agents/:id answered 409 `version_conflict`; `agent` is the current agent. */
export class ProfileConflictError extends Error {
  readonly agent: Agent;

  constructor(agent: Agent) {
    super('agent profile version conflict');
    this.name = 'ProfileConflictError';
    this.agent = agent;
  }
}

/**
 * A budget PUT answered 409 `version_conflict`; `budget` is the current value it carries (an
 * {@link AgentBudget} for an agent, an {@link AgentBudgetDefault} for the caller's default).
 */
export class BudgetConflictError<T> extends Error {
  readonly budget: T;

  constructor(budget: T) {
    super('budget version conflict');
    this.name = 'BudgetConflictError';
    this.budget = budget;
  }
}

/** Agent creation call. */
export interface AgentsApi {
  /** Rejects with an ApiError whose reason is `handle_taken` (409) when the handle is in use. */
  createAgent(input: CreateAgentInput): Promise<Agent>;
  /** Retries creating the user's first agent; a no-op once they have one. */
  bootstrapAgent(): Promise<BootstrapResult>;
  /** The agent with the model it would run on now (`effective_model`, null when unknown). */
  getAgentDetail(agentId: string): Promise<AgentDetail>;
  /** Tokens and cost by model over the last 30 days (the server's default window). */
  getAgentUsage(agentId: string): Promise<AgentUsage>;
  /** The tools granted to the agent's active definition, with each tool's name. */
  getAgentTools(agentId: string): Promise<GetAgentToolsResponse>;
  /**
   * Replaces the agent's tool allowlist, saving a new definition version, and returns the saved
   * version. Rejects with a ZodError, without calling the API, when the list breaks the contract
   * and with an ApiError on a refusal (409 `version_conflict`, 422 for an unknown tool).
   */
  putAgentTools(
    agentId: string,
    tools: readonly AgentToolGrant[],
    expectedVersion: number,
    acknowledge?: boolean,
  ): Promise<PutAgentToolsResponse>;
  /** The agents this agent may delegate tasks to, with the definition version they were read at. */
  getAgentDelegates(agentId: string): Promise<AgentDelegatesResponse>;
  /**
   * Replaces the agent's delegation targets (at most 8 unique agent ids), saving a new definition
   * version, and returns the saved list. Rejects with a ZodError, without calling the API, when
   * the list breaks the contract, with a {@link ProfileConflictError} on 409 `version_conflict`
   * and with an ApiError on any other refusal (400 for ids the registry rejects).
   */
  putAgentDelegates(
    agentId: string,
    targetIds: readonly string[],
    expectedVersion: number,
  ): Promise<AgentDelegatesResponse>;
  /**
   * Archives the agent so it stops receiving messages, routines and mentions, and returns it as the
   * server now has it. Rejects with a {@link ProfileConflictError} on 409 `version_conflict` and
   * with an ApiError whose reason is `default_agent` (409) for the user's default agent.
   */
  archiveAgent(agentId: string, expectedVersion: number): Promise<Agent>;
  /** Restores an archived agent and returns it; {@link ProfileConflictError} on a stale version. */
  unarchiveAgent(agentId: string, expectedVersion: number): Promise<Agent>;
  /**
   * Makes the agent the user's default (PUT /v1/me/default-agent) and returns the new default's
   * id. Rejects with an ApiError: 404 `not_found`, or 409 `agent_archived` for an archived agent.
   */
  setDefaultAgent(agentId: string): Promise<SetDefaultAgentResponse>;
  /** Permanently deletes an archived agent and its data; 409 `not_archived` otherwise. */
  deleteAgentPermanently(agentId: string): Promise<void>;
  /**
   * Changes the agent's title, description and/or instructions and returns the saved agent (with
   * its bumped version). Rejects with a ZodError, without calling the API, when the patch breaks
   * the contract (empty title or instructions, over the limits, nothing to change) and with a
   * {@link ProfileConflictError} on 409 `version_conflict`.
   */
  updateAgentProfile(agentId: string, expectedVersion: number, patch: ProfilePatch): Promise<Agent>;
  /**
   * Changes the agent's @handle (PUT /v1/agents/:id/handle) and returns the saved agent; the old
   * handle keeps working for 30 days. Rejects with a ZodError, without calling the API, for a
   * handle that breaks the contract and with an ApiError on a refusal (409 `handle_taken` or
   * `not_active`).
   */
  renameAgentHandle(agentId: string, handle: string): Promise<Agent>;
  /** The agent's spend limits, where they come from, and what it spent today and this month. */
  getAgentBudget(agentId: string): Promise<AgentBudget>;
  /**
   * Saves the agent's own limits and returns the saved budget. Rejects with a ZodError, without
   * calling the API, when the body breaks the contract, and with a {@link BudgetConflictError}
   * carrying the current budget on 409 `version_conflict`.
   */
  putAgentBudget(agentId: string, body: PutAgentBudget): Promise<AgentBudget>;
  /** Removes the agent's own limits so its default applies again. */
  deleteAgentBudget(agentId: string): Promise<void>;
  /** The caller's default limits for their agents, with the deployment default. */
  getAgentBudgetDefault(): Promise<AgentBudgetDefault>;
  /**
   * Saves the caller's default limits and returns the saved default. Rejects with a ZodError,
   * without calling the API, when the body breaks the contract, and with a
   * {@link BudgetConflictError} carrying the current default on 409 `version_conflict`.
   */
  putAgentBudgetDefault(body: PutAgentBudgetDefault): Promise<AgentBudgetDefault>;
  /** Removes the caller's saved default so the deployment default applies again. */
  deleteAgentBudgetDefault(): Promise<void>;
}

/** Maps a 409 `version_conflict` (it carries the current agent) to a ProfileConflictError. */
export function asConflict(err: unknown): unknown {
  if (err instanceof ApiError && err.status === HTTP_CONFLICT) {
    const stale = StaleModelSelectionBody.safeParse(err.body);
    if (stale.success) return new ProfileConflictError(stale.data.agent);
  }
  return err;
}

/** Puts a budget body; a 409 `version_conflict` carrying a valid `budget` becomes a conflict. */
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

/** The calls of one agent's budget. */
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

/** The calls of the caller's default budget for their agents. */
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

/**
 * Creates the agent creation client.
 * @param config - base URLs and token getter.
 * @returns the agents client.
 */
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
    getAgentUsage: async (agentId) =>
      AgentUsage.parse(await send<unknown>(config, agentUrl(base, agentId, '/usage'))),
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
