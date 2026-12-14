import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Api } from '../api';
import { SecretsSection } from './SecretsSection';

const HINT = 'Fill in every field to add the secret.';

async function setup() {
  const secrets = { list: jest.fn().mockResolvedValue([]), create: jest.fn() };
  const listAgents = jest.fn().mockResolvedValue({ agents: [], nextPageToken: null });
  const api = { secrets, listAgents } as unknown as Api;
  render(<SecretsSection api={api} onUnauthorized={jest.fn()} />);
  await act(async () => undefined);
}

const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('Add secret hint', () => {
  it('says in text why the button is blocked, and drops the hint once the form is complete', async () => {
    await setup();
    const add = screen.getByRole('button', { name: 'Add secret' });
    expect(add).toBeDisabled();
    expect(add).toHaveAccessibleDescription(HINT);
    change('Name', 'new-token');
    change('Host', 'api.example.com');
    change('Value', 'fake-secret-value-do-not-use');
    expect(add).toBeEnabled();
    expect(add).not.toHaveAccessibleDescription();
    expect(screen.queryByText(HINT)).toBeNull();
  });
});
