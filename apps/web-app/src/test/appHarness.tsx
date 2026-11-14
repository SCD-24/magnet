import { render } from '@testing-library/react';
import { BUILTIN_AGENT_TEMPLATES } from '@magnet/api-contract/agent-templates';
import { App } from '../App';
import type { AgentTemplateItem } from '../agentsPage/agentTemplatesApi';

/** The built-in agent definitions as GET /v1/me/agent-templates lists them with no overrides. */
export const BUILTIN_TEMPLATES: AgentTemplateItem[] = BUILTIN_AGENT_TEMPLATES.map((t) => ({
  ...t,
  builtin: true,
  customized: false,
}));

/**
 * An agent definitions client whose methods are jest mocks.
 * @param templates - what listTemplates resolves with.
 * @returns the client to pass as `agentTemplates`.
 */
export function makeAgentTemplates(templates: AgentTemplateItem[] = BUILTIN_TEMPLATES) {
  return {
    listTemplates: jest.fn().mockResolvedValue(templates),
    createTemplate: jest.fn(),
    updateTemplate: jest.fn(),
    deleteTemplate: jest.fn().mockResolvedValue(undefined),
    resetDefaults: jest.fn().mockResolvedValue(undefined),
  };
}

/**
 * A signed-in (or, with `null`, signed-out) auth stub whose methods are jest mocks.
 * @param token - the session token `load` resolves and `getToken` returns.
 * @returns the auth object to pass to `<App>`.
 */
export function makeAuth(token: string | null = 'tok') {
  return {
    load: jest.fn().mockResolvedValue(token),
    getToken: () => token,
    signIn: jest.fn(),
    signOut: jest.fn(),
    completeSignIn: jest.fn(),
    stepUp: jest.fn(),
    onChange: jest.fn(() => () => undefined),
  };
}

/**
 * The api stubs every App test needs, with `overrides` spread over them.
 * @param overrides - stubs that replace or extend the defaults.
 * @returns the api object (cast with `as never` where `<App>` needs it).
 */
export function baseAppApi<T extends object = Record<never, never>>(overrides: T = {} as T) {
  return {
    getMe: jest.fn().mockResolvedValue({ userId: 'U', username: 's', defaultAgentId: null }),
    listAgents: jest.fn().mockResolvedValue({ agents: [], nextPageToken: null }),
    listModels: jest.fn().mockResolvedValue({ models: [] }),
    getThreadEvents: jest.fn().mockResolvedValue({ events: [], nextAfter: null }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
    getAgentDelegates: jest
      .fn()
      .mockResolvedValue({ agent_id: 'A', version: 1, can_delegate_to: [] }),
    listAgentSkills: jest.fn().mockResolvedValue([]),
    getModelRouting: jest
      .fn()
      .mockResolvedValue({ tiers: {}, decider: null, allow_stronger: false, version: 0 }),
    listDecisionProviders: jest.fn().mockResolvedValue({ providers: [] }),
    listDecisionModels: jest.fn().mockResolvedValue({ models: [] }),
    ...overrides,
  };
}

interface RenderAppOptions {
  api: object;
  auth?: ReturnType<typeof makeAuth>;
  resume?: unknown;
  agentTemplates?: ReturnType<typeof makeAgentTemplates>;
  admin?: unknown;
  stream?: () => () => void;
}

/**
 * Renders `<App>` with an inert stream and a fixed id generator.
 * @param options - the api, optional auth (defaults to signed in), optional step-up resume and
 *   the agent definitions client (defaults to the built-ins).
 * @returns the auth stub that was used.
 */
export function renderApp(options: RenderAppOptions) {
  const { api, auth = makeAuth(), resume, agentTemplates = makeAgentTemplates() } = options;
  const { admin, stream = () => () => undefined } = options;
  render(
    <App
      auth={auth}
      api={api as never}
      stream={stream as never}
      admin={admin as never}
      newId={() => 'N1'}
      resume={resume as never}
      agentTemplates={agentTemplates}
    />,
  );
  return auth;
}
