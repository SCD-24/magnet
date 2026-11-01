import { act, fireEvent, render, screen } from '@testing-library/react';
import { ApiError, type Agent, type Api } from '../api';
import { NewAgentModal } from './NewAgentModal';
import { buildInput, defaultModelValue } from './useNewAgentForm';

const MODELS = [
  { provider: 'openai', model: 'gpt-4o', display_name: 'GPT-4o', default_for: [] },
  {
    provider: 'anthropic',
    model: 'sonnet',
    display_name: 'Sonnet',
    default_for: ['COORDINATOR' as const],
  },
];
const CREATED: Agent = { id: 'N1', handle: '@dev-agent', status: 'active' };
const WORKER_A = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const WORKER_B = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const WORKERS: Agent[] = [
  { id: WORKER_A, handle: '@worker-a', status: 'active' },
  { id: WORKER_B, handle: '@worker-b', status: 'active' },
];

interface Extra {
  archivedAgents?: Agent[];
  hiddenIds?: Set<string>;
}

function setup(
  overrides: Partial<Record<keyof Api, jest.Mock>> = {},
  agents: Agent[] = [],
  extra: Extra = {},
) {
  const api = {
    listModels: jest.fn().mockResolvedValue({ models: MODELS }),
    createAgent: jest.fn().mockResolvedValue(CREATED),
    ...overrides,
  };
  const props = {
    onClose: jest.fn(),
    onCreated: jest.fn(),
    onUnauthorized: jest.fn(),
    onPlaced: jest.fn(),
    onRemoved: jest.fn(),
    onOpenAgent: jest.fn(),
  };
  render(<NewAgentModal api={api as unknown as Api} agents={agents} {...extra} {...props} />);
  return { api, ...props };
}

const create = (): HTMLElement => screen.getByRole('button', { name: 'Create' });
const handle = (): HTMLElement => screen.getByLabelText('Handle');

async function ready(): Promise<void> {
  await screen.findByRole('combobox', { name: 'Model' });
}

describe('buildInput / defaultModelValue', () => {
  it('omits an empty title and the platform-default model', () => {
    expect(buildInput({ role: 'qa', handle: 'qa-1', title: '  ', model: '' })).toEqual({
      role: 'qa',
      handle: 'qa-1',
    });
  });

  it('splits the encoded pin into provider and model', () => {
    const model = JSON.stringify(['openai', 'gpt-4o']);
    expect(buildInput({ role: 'dev', handle: 'dev-1', title: ' Dev ', model })).toEqual({
      role: 'dev',
      handle: 'dev-1',
      title: 'Dev',
      provider: 'openai',
      model: 'gpt-4o',
    });
  });

  it('picks the COORDINATOR default or none', () => {
    expect(defaultModelValue({ models: MODELS })).toBe(JSON.stringify(['anthropic', 'sonnet']));
    expect(defaultModelValue({ models: [MODELS[0]] })).toBe('');
    expect(defaultModelValue({ models: null })).toBe('');
  });
});

describe('NewAgentModal', () => {
  it('is a titled dialog with Create disabled until a role is picked, focus on the first card', async () => {
    setup();
    await ready();
    expect(screen.getByRole('dialog', { name: 'New agent' })).toBeVisible();
    expect(create()).toBeDisabled();
    expect(screen.getAllByRole('radio')[0]).toHaveFocus();
  });

  it('fills a suggested handle and title and defaults the model to the role default', async () => {
    const { api, onCreated } = setup();
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    expect(handle()).toHaveValue('dev-agent');
    expect(screen.getByLabelText('Title (optional)')).toHaveValue('Developer');
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue('Sonnet');
    expect(create()).toBeEnabled();
    await act(async () => fireEvent.click(create()));
    expect(api.createAgent).toHaveBeenCalledWith({
      handle: 'dev-agent',
      role: 'dev',
      title: 'Developer',
      provider: 'anthropic',
      model: 'sonnet',
    });
    expect(onCreated).toHaveBeenCalledWith(CREATED);
  });

  it('keeps a handle the user edited when another role is picked', async () => {
    setup();
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    fireEvent.change(handle(), { target: { value: 'mine' } });
    fireEvent.click(screen.getByRole('radio', { name: /QA/ }));
    expect(handle()).toHaveValue('mine');
    expect(screen.getByLabelText('Title (optional)')).toHaveValue('QA engineer');
  });

  it.each([
    ['ab', 'Use 3-32 characters.'],
    ['Bad_Name', 'Use lowercase letters, digits and hyphens only.'],
  ])('shows an inline error for %j and disables Create', async (value, message) => {
    setup();
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    fireEvent.change(handle(), { target: { value } });
    expect(screen.getByText(message)).toHaveAttribute('role', 'alert');
    expect(handle()).toHaveAttribute('aria-invalid', 'true');
    expect(create()).toBeDisabled();
  });

  it('rejects a handle that an existing agent has, as you type', async () => {
    setup({}, [{ id: 'A', handle: '@dev-agent', status: 'active' }]);
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    expect(screen.getByText(/already one of your agents/)).toBeVisible();
    expect(create()).toBeDisabled();
  });

  it('offers Open it for an active own agent and Show it for a hidden one', async () => {
    const mine: Agent = { id: 'A', handle: '@dev-agent', status: 'active' };
    const { onOpenAgent } = setup({}, [mine]);
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    expect(screen.getByText(/already one of your agents/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Open it' }));
    expect(onOpenAgent).toHaveBeenCalledWith('A');
  });

  it('offers Show it for an own agent hidden from the sidebar', async () => {
    const mine: Agent = { id: 'A', handle: '@dev-agent', status: 'active' };
    const { onOpenAgent } = setup({}, [mine], { hiddenIds: new Set(['A']) });
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    expect(screen.getByText(/hidden from the sidebar/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Show it' }));
    expect(onOpenAgent).toHaveBeenCalledWith('A');
  });

  it('restores an archived own agent and opens it', async () => {
    const old: Agent = { id: 'Z', handle: '@dev-agent', status: 'archived', version: 3 };
    const saved: Agent = { id: 'Z', handle: '@dev-agent', status: 'active', version: 4 };
    const unarchiveAgent = jest.fn().mockResolvedValue(saved);
    const { onPlaced, onOpenAgent } = setup({ unarchiveAgent }, [], { archivedAgents: [old] });
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    expect(screen.getByText(/one of your archived agents/)).toBeVisible();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Restore' })));
    expect(unarchiveAgent).toHaveBeenCalledWith('Z', 3);
    expect(onPlaced).toHaveBeenCalledWith(saved);
    expect(onOpenAgent).toHaveBeenCalledWith('Z');
  });

  it('focuses a role radio on first open', async () => {
    setup();
    await ready();
    expect(document.activeElement).toHaveAttribute('role', 'radio');
  });

  it('deletes an archived own agent after confirmation, then the name can be created', async () => {
    const old: Agent = { id: 'Z', handle: '@dev-agent', status: 'archived', version: 3 };
    const deleteAgentPermanently = jest.fn().mockResolvedValue(undefined);
    const { onRemoved } = setup({ deleteAgentPermanently }, [], { archivedAgents: [old] });
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const confirm = screen.getByRole('button', { name: 'Delete agent' });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/to confirm/), { target: { value: '@dev-agent' } });
    await act(async () => fireEvent.click(confirm));
    expect(deleteAgentPermanently).toHaveBeenCalledWith('Z');
    expect(onRemoved).toHaveBeenCalledWith('Z');
    expect(screen.getByRole('dialog', { name: 'New agent' })).toBeVisible();
    expect(handle()).toHaveFocus();
  });

  it("shows the plain taken message with no actions for someone else's handle", async () => {
    const createAgent = jest.fn().mockRejectedValue(new ApiError(409, 'conflict', 'handle_taken'));
    setup({ createAgent });
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    await act(async () => fireEvent.click(create()));
    expect(screen.getByText(/already taken/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /Restore|Show it|Open it|Delete/ })).toBeNull();
  });

  it('shows a taken-handle error on 409 and keeps what was entered', async () => {
    const createAgent = jest.fn().mockRejectedValue(new ApiError(409, 'conflict', 'handle_taken'));
    const { onCreated } = setup({ createAgent });
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Design/ }));
    fireEvent.change(screen.getByLabelText('Title (optional)'), { target: { value: 'Mine' } });
    await act(async () => fireEvent.click(create()));
    expect(screen.getByText(/already taken/)).toBeVisible();
    expect(handle()).toHaveValue('design-agent');
    expect(screen.getByLabelText('Title (optional)')).toHaveValue('Mine');
    expect(screen.getByRole('radio', { name: /Design/ })).toHaveAttribute('aria-checked', 'true');
    expect(create()).toBeDisabled();
    expect(onCreated).not.toHaveBeenCalled();
    fireEvent.change(handle(), { target: { value: 'design-2' } });
    expect(screen.queryByText(/already taken/)).toBeNull();
    expect(create()).toBeEnabled();
  });

  it('shows a general error for other failures and signs out on 401', async () => {
    const createAgent = jest.fn().mockRejectedValueOnce(new ApiError(500, 'unknown'));
    const { onUnauthorized } = setup({ createAgent });
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    await act(async () => fireEvent.click(create()));
    expect(screen.getByText(/Could not create the agent/)).toBeVisible();
    createAgent.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    await act(async () => fireEvent.click(create()));
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('cancels with the Cancel button and Escape', async () => {
    const { onClose } = setup();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('still lets you create with the platform default when models fail to load', async () => {
    const listModels = jest.fn().mockRejectedValue(new ApiError(500, 'unknown'));
    const { api } = setup({ listModels });
    expect(await screen.findByText(/Could not load models/)).toBeVisible();
    fireEvent.click(screen.getByRole('radio', { name: /Custom/ }));
    await act(async () => fireEvent.click(create()));
    expect(api.createAgent).toHaveBeenCalledWith({ handle: 'my-agent', role: 'custom' });
  });

  it('offers the delegates picker for a coordinator only, and PUTs the picks after create', async () => {
    const created: Agent = { id: 'N2', handle: '@coordinator', status: 'active', version: 1 };
    const putAgentDelegates = jest.fn().mockResolvedValue({});
    const createAgent = jest.fn().mockResolvedValue(created);
    const { onCreated } = setup({ createAgent, putAgentDelegates }, WORKERS);
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    expect(screen.queryByRole('group', { name: 'Can delegate to' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /Coordinator/ }));
    expect(screen.getByRole('group', { name: 'Can delegate to' })).toBeVisible();
    fireEvent.click(screen.getByRole('checkbox', { name: '@worker-b' }));
    await act(async () => fireEvent.click(create()));
    expect(putAgentDelegates).toHaveBeenCalledWith('N2', [WORKER_B], 1);
    expect(createAgent.mock.invocationCallOrder[0]).toBeLessThan(
      putAgentDelegates.mock.invocationCallOrder[0]!,
    );
    expect(onCreated).toHaveBeenCalledWith(created);
  });

  it('does not PUT when a coordinator picked no targets, or for another role', async () => {
    const putAgentDelegates = jest.fn();
    const { onCreated } = setup({ putAgentDelegates }, WORKERS);
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Coordinator/ }));
    await act(async () => fireEvent.click(create()));
    expect(putAgentDelegates).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith(CREATED);
  });

  it('keeps the created agent and offers Open agent when saving the targets fails', async () => {
    const putAgentDelegates = jest.fn().mockRejectedValue(new ApiError(400, 'unknown'));
    const { onCreated, api } = setup({ putAgentDelegates }, WORKERS);
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Coordinator/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: '@worker-a' }));
    await act(async () => fireEvent.click(create()));
    expect(screen.getByText(/agent was created, but its delegation targets/)).toBeVisible();
    expect(onCreated).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open agent' }));
    expect(onCreated).toHaveBeenCalledWith(CREATED);
    expect(api.createAgent).toHaveBeenCalledTimes(1);
  });
});
