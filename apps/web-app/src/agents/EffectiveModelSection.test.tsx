import type { AgentDetail, EffectiveModel, ListModelsResponse } from '@magnet/api-contract';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '../api';
import { ModelSection } from '../settings/ModelSection';
import { makeApi as makeModelApi } from '../settings/modelSectionTestHelpers';
import { EffectiveModelSection } from './EffectiveModelSection';

const AGENT = { id: 'A1', model_provider: null, model_id: null, version: 1 };
const OK: EffectiveModel = {
  provider: 'anthropic',
  model: 'claude-sonnet-4',
  source: 'agent',
  status: 'ok',
};

function detail(effective: EffectiveModel | null): AgentDetail {
  return {
    id: 'A1',
    handle: 'atlas',
    status: 'active',
    title: 'atlas',
    description: '',
    instructions: '',
    modelClass: 'coordinator',
    version: 1,
    model_provider: null,
    model_id: null,
    effective_model: effective,
  };
}

const CATALOG: ListModelsResponse = {
  models: [
    {
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      display_name: 'Claude Sonnet 4',
      default_for: [],
    },
  ],
};

function setup(effective: EffectiveModel | null, onOpenSettings?: () => void) {
  const api = {
    getAgentDetail: jest.fn().mockResolvedValue(detail(effective)),
    listModels: jest.fn().mockResolvedValue(CATALOG),
  };
  const onUnauthorized = jest.fn();
  render(
    <EffectiveModelSection
      api={api}
      agent={AGENT}
      onUnauthorized={onUnauthorized}
      onOpenSettings={onOpenSettings}
    />,
  );
  return { api, onUnauthorized };
}

describe('EffectiveModelSection', () => {
  it('shows Running on the display name, with no default tag for an agent choice', async () => {
    const { api } = setup(OK);
    expect(screen.getByRole('status')).toHaveTextContent('Checking the model');
    expect(await screen.findByText('Claude Sonnet 4')).toBeInTheDocument();
    expect(screen.getByText(/Running on/)).toBeInTheDocument();
    expect(screen.queryByText('default')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(api.getAgentDetail).toHaveBeenCalledWith('A1');
  });

  it('shows the model id when the catalogue does not list it', async () => {
    setup({ ...OK, provider: 'openai', model: 'gpt-5', source: 'default' });
    expect(await screen.findByText('gpt-5')).toBeInTheDocument();
  });

  it('shows the model id while the catalogue is unavailable', async () => {
    const api = {
      getAgentDetail: jest.fn().mockResolvedValue(detail(OK)),
      listModels: jest.fn().mockRejectedValue(new ApiError(500, 'unknown')),
    };
    render(<EffectiveModelSection api={api} agent={AGENT} onUnauthorized={jest.fn()} />);
    expect(await screen.findByText('claude-sonnet-4')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('tags a platform default with a small default tag', async () => {
    setup({ ...OK, source: 'default' });
    expect(await screen.findByText('Claude Sonnet 4')).toBeInTheDocument();
    expect(screen.getByText('default')).toBeInTheDocument();
  });

  it('warns and links to the providers when the provider is not connected', async () => {
    setup({ ...OK, status: 'provider_not_connected' });
    expect(await screen.findByText(/Anthropic isn't connected/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect Anthropic' })).toHaveAttribute(
      'href',
      '/settings/account#model-providers',
    );
  });

  it('offers Sign in again when the provider needs sign-in again', async () => {
    setup({ ...OK, provider: 'openai', model: 'gpt-5', status: 'provider_needs_reauth' });
    expect(await screen.findByText(/OpenAI sign-in expired/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in again' })).toHaveAttribute(
      'href',
      '/settings/account#model-providers',
    );
  });

  it('names a generic provider when nothing could be resolved', async () => {
    setup({ provider: '', model: '', source: 'default', status: 'provider_not_connected' });
    expect(await screen.findByText('No model available')).toBeInTheDocument();
    expect(screen.getByText(/A model provider isn't connected/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect a provider' })).toBeInTheDocument();
  });

  it('warns that the model is gone and moves focus to the model picker', async () => {
    render(<input aria-label="Model" id="model-select" />);
    setup({ ...OK, status: 'model_not_allowed' });
    expect(await screen.findByText('Model no longer available, pick another')).toBeVisible();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Choose a model' }));
    expect(screen.getByRole('textbox', { name: 'Model' })).toHaveFocus();
  });

  it.each([
    ['sonnet', 'Model'],
    [null, 'Provider'],
  ])('lands on an enabled field when the pinned model is %s', async (model, expected) => {
    const pinned = {
      id: 'A1',
      handle: 'atlas',
      status: 'active',
      version: 1,
      model_provider: model && 'openai',
      model_id: model,
    } as const;
    render(
      <ModelSection api={makeModelApi() as never} agent={pinned} onUnauthorized={jest.fn()} />,
    );
    await screen.findByRole('combobox', { name: 'Provider' });
    setup({ ...OK, status: 'model_not_allowed' });
    fireEvent.click(await screen.findByRole('button', { name: 'Choose a model' }));
    expect(screen.getByRole('combobox', { name: expected })).toHaveFocus();
    expect(screen.getByRole('combobox', { name: expected })).toBeEnabled();
  });

  it('opens Settings in the app when the action is clicked and a handler is given', async () => {
    const onOpenSettings = jest.fn();
    setup({ ...OK, status: 'provider_not_connected' }, onOpenSettings);
    const link = await screen.findByRole('link', { name: 'Connect Anthropic' });
    expect(fireEvent.click(link)).toBe(false);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('leaves a modified click to the browser', async () => {
    const onOpenSettings = jest.fn();
    setup({ ...OK, status: 'provider_not_connected' }, onOpenSettings);
    const link = await screen.findByRole('link', { name: 'Connect Anthropic' });
    fireEvent.click(link, { ctrlKey: true });
    expect(onOpenSettings).not.toHaveBeenCalled();
  });

  it('says the status is unavailable, without an error state, and retries', async () => {
    const { api } = setup(null);
    expect(await screen.findByText('Model status unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    api.getAgentDetail.mockResolvedValue(detail(OK));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Claude Sonnet 4')).toBeInTheDocument();
  });

  it('shows an inline error with Retry when the load fails', async () => {
    const api = { getAgentDetail: jest.fn().mockRejectedValue(new ApiError(500, 'unknown')) };
    render(<EffectiveModelSection api={api} agent={AGENT} onUnauthorized={jest.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the model status.');
    api.getAgentDetail.mockResolvedValue(detail(OK));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('claude-sonnet-4')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('signs out when the session ended', async () => {
    const api = { getAgentDetail: jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized')) };
    const onUnauthorized = jest.fn();
    render(<EffectiveModelSection api={api} agent={AGENT} onUnauthorized={onUnauthorized} />);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });

  it('loads again when the pinned model changes', async () => {
    const api = { getAgentDetail: jest.fn().mockResolvedValue(detail(OK)) };
    const ui = (model: string | null) => (
      <EffectiveModelSection
        api={api}
        agent={{ ...AGENT, model_id: model, model_provider: 'openai', version: 2 }}
        onUnauthorized={jest.fn()}
      />
    );
    const view = render(ui(null));
    await screen.findByText('claude-sonnet-4');
    api.getAgentDetail.mockResolvedValue(detail({ ...OK, model: 'gpt-5', provider: 'openai' }));
    view.rerender(ui('gpt-5'));
    expect(await screen.findByText('gpt-5')).toBeInTheDocument();
    expect(api.getAgentDetail).toHaveBeenCalledTimes(2);
  });
});
