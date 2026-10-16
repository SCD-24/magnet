import { screen, waitFor } from '@testing-library/react';
import { ApiError } from '../api';
import { readFixture } from '../test/contractFixtures';
import {
  AGENT,
  ANTHROPIC,
  OPENAI,
  OPENAI_LABEL,
  fixtureAgent,
  makeApi,
  pick,
  reject,
  save,
  setup,
} from './modelSectionTestHelpers';

const UNREAD_TEXT = "Saved, but couldn't reload the agent. Refresh to see the latest.";

describe('ModelSection read-back failure (502)', () => {
  function unreadApi() {
    const api = makeApi();
    api.setAgentModel.mockRejectedValueOnce(reject(502, 'set-model.502-read-failed.json'));
    api.setAgentModel.mockResolvedValue(readFixture('set-model.200.json'));
    return api;
  }

  it('refetches the agent and applies it like a 200', async () => {
    const api = unreadApi();
    api.getAgent.mockResolvedValue(readFixture('set-model.200.json'));
    const { onAgentChanged } = setup(api);
    const select = await pick(OPENAI);
    save();
    expect(await screen.findByText('Model saved.')).toBeInTheDocument();
    expect(api.getAgent).toHaveBeenCalledTimes(1);
    expect(api.getAgent).toHaveBeenCalledWith(AGENT.id);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(select).toHaveValue(OPENAI_LABEL);
    expect(screen.getByRole('button', { name: 'Save model' })).toBeDisabled();
    const returned = fixtureAgent('set-model.200.json');
    expect(onAgentChanged).toHaveBeenCalledWith(AGENT.id, returned);
    await pick(ANTHROPIC);
    save();
    await waitFor(() => expect(api.setAgentModel).toHaveBeenCalledTimes(2));
    expect(api.setAgentModel.mock.calls[1][1].expected_version).toBe(returned.version);
  });

  it('keeps the committed pin and the old version when the refetch fails', async () => {
    const api = unreadApi();
    api.getAgent.mockRejectedValue(new ApiError(503, 'unknown', '', null));
    const { onAgentChanged } = setup(api);
    const select = await pick(OPENAI);
    save();
    const status = await screen.findByText(UNREAD_TEXT);
    expect(status).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Could not save the model. Try again.')).not.toBeInTheDocument();
    expect(select).not.toHaveAttribute('aria-invalid', 'true');
    expect(select).toHaveValue(OPENAI_LABEL);
    expect(screen.getByRole('button', { name: 'Save model' })).toBeDisabled();
    expect(onAgentChanged).toHaveBeenCalledWith(AGENT.id, {
      model_provider: 'openai',
      model_id: 'gpt-4o',
      version: AGENT.version,
    });
    await pick(ANTHROPIC);
    save();
    await waitFor(() => expect(api.setAgentModel).toHaveBeenCalledTimes(2));
    expect(api.setAgentModel.mock.calls[1][1].expected_version).toBe(AGENT.version);
  });

  it('shows the generic alert for a 502 registry_unavailable and does not refetch', async () => {
    const api = makeApi();
    const body = { code: 'registry_unavailable', message: 'registry unavailable' };
    api.setAgentModel.mockRejectedValue(new ApiError(502, 'unknown', body.code, body));
    setup(api);
    await pick(OPENAI);
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the model.');
    expect(api.getAgent).not.toHaveBeenCalled();
  });

  it('calls onUnauthorized when the refetch gets a 401', async () => {
    const api = unreadApi();
    api.getAgent.mockRejectedValue(new ApiError(401, 'unauthorized', '', null));
    const { onUnauthorized } = setup(api);
    await pick(OPENAI);
    save();
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save model' })).toBeEnabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(UNREAD_TEXT)).not.toBeInTheDocument();
  });
});
