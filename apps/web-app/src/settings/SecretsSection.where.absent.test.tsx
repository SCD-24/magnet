import { act, render, screen } from '@testing-library/react';
import { ApiError, type Api } from '../api';
import { SecretsSection } from './SecretsSection';
import { ATLAS, SET, client, setup } from './whereTestKit';

const LINE =
  "This server can't tell whether your secrets are sent from the shared computer. A secret limited to certain agents may not be sent from it, or only during a command that asks for it.";

describe('No data: route absent', () => {
  it('says what is still true under the list when the server answers 404, and hides the block', async () => {
    await setup(new ApiError(404, 'not_found'));
    const line = screen.getByText(LINE);
    expect(line).toHaveClass('settings-help');
    expect(line.closest('[role="alert"], [aria-live]')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Where it works' })).toBeNull();
    const list = screen.getByRole('list', { name: 'Secrets' });
    expect(list.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says it when the client has no way to ask', async () => {
    const secrets = { ...client([SET], {}), where: undefined };
    const listAgents = jest.fn().mockResolvedValue({ agents: [ATLAS], nextPageToken: null });
    const api = { secrets, listAgents } as unknown as Api;
    render(<SecretsSection api={api} onUnauthorized={jest.fn()} />);
    await act(async () => undefined);
    expect(screen.getByText(LINE)).toBeInTheDocument();
  });

  it('is not shown when the state is reported', async () => {
    await setup({ secrets: [{ id: SET.id, secretState: 'ok', computers: [] }] });
    expect(screen.queryByText(LINE)).toBeNull();
  });

  it('is not shown after a failed read: that says it could not check', async () => {
    await setup(new Error('down'));
    expect(screen.queryByText(LINE)).toBeNull();
  });

  it('is not shown while there are no secrets', async () => {
    await setup(new ApiError(404, 'not_found'), { rows: [] });
    expect(screen.queryByText(LINE)).toBeNull();
  });
});
