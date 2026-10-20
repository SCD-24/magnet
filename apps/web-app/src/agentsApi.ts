import {
  AgentDetail,
  AgentUsage,
  Agent as ContractAgent,
  GetAgentToolsResponse,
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

/** Body of POST /v1/agents; provider and model go together or are both omitted. */
export interface CreateAgentInput {
  handle: string;
  title?: string;
  role: NewAgentRole;
  provider?: string;
  model?: string;
}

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
   * Archives the agent so it stops receiving messages, routines and mentions, and returns it as the
   * server now has it. Rejects with a {@link ProfileConflictError} on 409 `version_conflict` and
   * with an ApiError whose reason is `default_agent` (409) for the user's default agent.
   */
  archiveAgent(agentId: string, expectedVersion: number): Promise<Agent>;
  /** Restores an archived agent and returns it; {@link ProfileConflictError} on a stale version. */
  unarchiveAgent(agentId: string, expectedVersion: number): Promise<Agent>;
  /** Permanently deletes an archived agent and its data; 409 `not_archived` otherwise. */
  deleteAgentPermanently(agentId: string): Promise<void>;
  /**
   * Changes the agent's title, description and/or instructions and returns the saved agent (with
   * its bumped version). Rejects with a ZodError, without calling the API, when the patch breaks
   * the contract (empty title or instructions, over the limits, nothing to change) and with a
   * {@link ProfileConflictError} on 409 `version_conflict`.
   */
  updateAgentProfile(agentId: string, expectedVersion: number, patch: ProfilePatch): Promise<Agent>;
}

/** Maps a 409 `version_conflict` (it carries the current agent) to a ProfileConflictError. */
function asConflict(err: unknown): unknown {
  if (err instanceof ApiError && err.status === HTTP_CONFLICT) {
    const stale = StaleModelSelectionBody.safeParse(err.body);
    if (stale.success) return new ProfileConflictError(stale.data.agent);
  }
  return err;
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

async function deletePermanently(config: ApiConfig, agentId: string): Promise<void> {
  const url = agentUrl(config.apiUrl, agentId, '/permanent');
  await send<unknown>(config, url, undefined, 'DELETE');
}

function agentUrl(base: string, agentId: string, suffix = ''): string {
  return `${base}/v1/agents/${encodeURIComponent(agentId)}${suffix}`;
}

async function getTools(config: ApiConfig, url: string): Promise<GetAgentToolsResponse> {
  return GetAgentToolsResponse.parse(await send<unknown>(config, url));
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
    getAgentUsage: async (agentId) =>
      AgentUsage.parse(await send<unknown>(config, agentUrl(base, agentId, '/usage'))),
    archiveAgent: (agentId, expectedVersion) => archive(config, agentId, expectedVersion),
    unarchiveAgent: (agentId, expectedVersion) => unarchive(config, agentId, expectedVersion),
    deleteAgentPermanently: (agentId) => deletePermanently(config, agentId),
    updateAgentProfile: async (agentId, expectedVersion, patch) => {
      const { title, description, instructions } = patch;
      const request = UpdateAgentProfile.parse({
        expected_version: expectedVersion,
        ...(title === undefined ? {} : { title }),
        ...(description === undefined ? {} : { description }),
        ...(instructions === undefined ? {} : { instructions }),
      });
      return await patchProfile(config, agentId, request);
    },
  };
}
