import { render } from '@testing-library/react';
import { App } from '../App';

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
    ...overrides,
  };
}

interface RenderAppOptions {
  api: object;
  auth?: ReturnType<typeof makeAuth>;
  resume?: unknown;
}

/**
 * Renders `<App>` with an inert stream and a fixed id generator.
 * @param options - the api, optional auth (defaults to signed in) and optional step-up resume.
 * @returns the auth stub that was used.
 */
export function renderApp({ api, auth = makeAuth(), resume }: RenderAppOptions) {
  render(
    <App
      auth={auth}
      api={api as never}
      stream={() => () => undefined}
      newId={() => 'N1'}
      resume={resume as never}
    />,
  );
  return auth;
}
