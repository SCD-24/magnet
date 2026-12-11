import { act, render, screen, within } from '@testing-library/react';
import type { Api } from '../api';
import { SecretsSection } from './SecretsSection';
import {
  ATLAS,
  PENDING,
  REVOKED,
  SET,
  answer,
  client,
  setup,
  shared,
  withWhere,
} from './whereTestKit';

const STATUS_COLUMN = 5;
const statusCell = (name = 'github-token'): HTMLElement => {
  const row = screen
    .getByRole('cell', { name: new RegExp(`^${name}`) })
    .closest('tr') as HTMLElement;
  return within(row).getAllByRole('cell')[STATUS_COLUMN] as HTMLElement;
};

const withheld = (over: Record<string, unknown> = {}) =>
  shared({ state: 'withheld_shared_computer', rootNow: true, ...over });

describe('Status cell cue: Off on shared computer', () => {
  it('adds a second line with a hidden Warning prefix to a set secret that is withheld', async () => {
    await setup(answer([withheld()]));
    const cell = statusCell();
    expect(within(cell).getByText('Set', { exact: false })).toBeInTheDocument();
    const cue = within(cell).getByText('Off on shared computer');
    expect(cue.closest('p')).toHaveClass('where-warning', 'settings-help');
    expect(cue.closest('p')?.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(within(cell).getByText('Warning:', { exact: false })).toHaveClass('visually-hidden');
    expect(cell.querySelector('[role="alert"], [aria-live]')).toBeNull();
  });

  it('is absent when the shared computer attaches the secret', async () => {
    await setup(answer([shared()]));
    expect(within(statusCell()).queryByText('Off on shared computer')).toBeNull();
  });

  it('is absent when only the secret needs a window', async () => {
    await setup(answer([shared({ state: 'needs_window' })]));
    expect(within(statusCell()).queryByText('Off on shared computer')).toBeNull();
  });

  it('is absent for an own computer line, even a withheld-looking one', async () => {
    await setup(answer([withheld({ kind: 'own' })]));
    expect(within(statusCell()).queryByText('Off on shared computer')).toBeNull();
  });

  it('is absent while the first read is loading', async () => {
    const secrets = withWhere(client([SET], answer([withheld()])));
    secrets.where.mockReturnValue(new Promise(() => undefined));
    const listAgents = jest.fn().mockResolvedValue({ agents: [ATLAS], nextPageToken: null });
    const api = { secrets, listAgents } as unknown as Api;
    render(<SecretsSection api={api} onUnauthorized={jest.fn()} />);
    await act(async () => undefined);
    expect(within(statusCell()).queryByText('Off on shared computer')).toBeNull();
  });

  it('is absent when the read failed', async () => {
    await setup(new Error('down'));
    expect(within(statusCell()).queryByText('Off on shared computer')).toBeNull();
  });

  it('is absent when the server did not report the secret ok', async () => {
    await setup(answer([withheld()], 'no_agents_ticked'));
    expect(within(statusCell()).queryByText('Off on shared computer')).toBeNull();
  });

  it("keeps today's text for pending and revoked rows", async () => {
    const body = {
      secrets: [PENDING, REVOKED].map((row) => ({
        id: row.id,
        secretState: 'ok',
        computers: [withheld()],
      })),
    };
    await setup(body, { rows: [PENDING, REVOKED] });
    expect(within(statusCell('stripe-key')).queryByText('Off on shared computer')).toBeNull();
    expect(within(statusCell('old-token')).queryByText('Off on shared computer')).toBeNull();
    expect(within(statusCell('stripe-key')).getByText('Waiting for a value')).toBeInTheDocument();
    expect(within(statusCell('old-token')).getByText('Revoked')).toBeInTheDocument();
  });

  it('marks only the withheld row among several', async () => {
    const other = { ...SET, id: '44444444-4444-4444-8444-444444444444', name: 'npm-token' };
    const body = {
      secrets: [
        { id: SET.id, secretState: 'ok', computers: [withheld()] },
        { id: other.id, secretState: 'ok', computers: [shared()] },
      ],
    };
    await setup(body, { rows: [SET, other] });
    expect(within(statusCell()).getByText('Off on shared computer')).toBeInTheDocument();
    expect(within(statusCell('npm-token')).queryByText('Off on shared computer')).toBeNull();
  });
});
