import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent, Api } from '../api';
import { SecretsSection } from './SecretsSection';

export const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
export const BOREALIS: Agent = { id: 'A2', handle: 'borealis', status: 'active' };
export const CYGNUS: Agent = { id: 'A3', handle: 'cygnus', status: 'archived' };
export const SET: SecretSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'github-token',
  host: 'api.github.com',
  scheme: 'bearer',
  status: 'set',
  reason: null,
  requestedByAgent: 'A1',
  taskId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  setAt: '2026-01-02T00:00:00.000Z',
  pathPrefixes: [],
  agentIds: ['A1'],
  unscopedDefault: false,
  respectExistingAuth: false,
  askEachTime: false,
  allowUnattended: false,
  injections: [],
};
export const PENDING: SecretSummary = {
  ...SET,
  id: '22222222-2222-4222-8222-222222222222',
  name: 'stripe-key',
  status: 'pending',
  setAt: null,
};
export const REVOKED: SecretSummary = {
  ...SET,
  id: '33333333-3333-4333-8333-333333333333',
  name: 'old-token',
  status: 'revoked',
};

export type Computer = Record<string, unknown>;
export const shared = (over: Computer = {}): Computer => ({
  kind: 'shared',
  id: 'vm-shared',
  agentIds: ['A1'],
  state: 'attached',
  rootNow: false,
  rootBefore: false,
  ...over,
});
export const own = (over: Computer = {}): Computer =>
  shared({ kind: 'own', id: 'vm-own', ...over });
export const answer = (computers: Computer[], secretState = 'ok') => ({
  secrets: [{ id: SET.id, secretState, computers }],
});

export function client(rows: SecretSummary[], body: unknown | Error) {
  return {
    list: jest.fn().mockResolvedValue(rows),
    where: jest.fn(),
    updateRouting: jest.fn().mockResolvedValue(SET),
    setValue: jest.fn(),
    create: jest.fn(),
    revoke: jest.fn(),
    deleteRecord: jest.fn(),
    publicValues: jest.fn().mockResolvedValue([]),
    body,
  };
}

export function withWhere(c: ReturnType<typeof client>) {
  const { parseSecretWhere } = jest.requireActual('../secretWhere');
  c.where.mockImplementation(() =>
    c.body instanceof Error ? Promise.reject(c.body) : Promise.resolve(parseSecretWhere(c.body)),
  );
  return c;
}

export async function setup(
  body: unknown | Error,
  opts: { rows?: SecretSummary[]; agents?: Agent[]; give?: jest.Mock } = {},
) {
  const secrets = withWhere(client(opts.rows ?? [SET], body));
  const listAgents = jest
    .fn()
    .mockResolvedValue({ agents: opts.agents ?? [ATLAS, BOREALIS, CYGNUS], nextPageToken: null });
  const api = { secrets, listAgents } as unknown as Api;
  const view = render(
    <SecretsSection api={api} onUnauthorized={jest.fn()} onOpenAgentComputer={opts.give} />,
  );
  await act(async () => undefined);
  return { secrets, ...view };
}

export const cardOf = (name: string): HTMLElement =>
  screen.getByRole('heading', { level: 4, name }).closest('li') as HTMLElement;
export const cell = (name = 'github-token'): HTMLElement =>
  within(cardOf(name)).getByRole('group', { name: 'Where it works' });
export const details = async (root: HTMLElement) => {
  await act(
    async () => void fireEvent.click(within(root).getByRole('button', { name: 'Details' })),
  );
};
