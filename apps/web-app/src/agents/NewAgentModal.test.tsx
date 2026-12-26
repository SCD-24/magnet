import { act, fireEvent, render, screen } from '@testing-library/react';
import { BUILTIN_AGENT_TEMPLATES } from '@magnet/api-contract/agent-templates';
import type { AgentTemplateItem, AgentTemplatesApi } from '../agentsPage/agentTemplatesApi';
import { ApiError, type Agent, type Api } from '../api';
import { NewAgentModal } from './NewAgentModal';
import { pickOption } from '../settings/modelSectionTestHelpers';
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

const BUILTINS: AgentTemplateItem[] = BUILTIN_AGENT_TEMPLATES.map((t) => ({
  ...t,
  builtin: true,
  customized: false,
}));
const WRITER: AgentTemplateItem = {
  key: 'custom-01ARZ3NDEKTSV4RRFFQ69G5FAV',
  builtin: false,
  customized: false,
  title: 'Writer',
  description: 'Writes the docs.',
  instructions: 'Write clear docs.',
  cardDescription: '',
  handleHint: 'writer',
};

function makeTemplates(list: jest.Mock = jest.fn().mockResolvedValue(BUILTINS)) {
  return { listTemplates: list } as unknown as AgentTemplatesApi & { listTemplates: jest.Mock };
}

interface Extra {
  archivedAgents?: Agent[];
  hiddenIds?: Set<string>;
  templates?: AgentTemplatesApi;
  initialTemplate?: string;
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
  const templates = makeTemplates();
  render(
    <NewAgentModal
      api={api as unknown as Api}
      agents={agents}
      templates={templates}
      {...extra}
      {...props}
    />,
  );
  return { api, ...props };
}

const create = (): HTMLElement => screen.getByRole('button', { name: 'Create' });
const handle = (): HTMLElement => screen.getByLabelText('Handle');

async function ready(): Promise<void> {
  await screen.findByRole('combobox', { name: 'Model' });
  await screen.findByRole('radio', { name: /Developer/ });
}

describe('buildInput / defaultModelValue', () => {
  it('omits an empty title and the platform-default model', () => {
    expect(buildInput({ choice: 'qa', handle: 'qa-1', title: '  ', model: '' })).toEqual({
      template: 'qa',
      handle: 'qa-1',
    });
  });

  it('splits the encoded pin into provider and model', () => {
    const model = JSON.stringify(['openai', 'gpt-4o']);
    expect(buildInput({ choice: 'dev', handle: 'dev-1', title: ' Dev ', model })).toEqual({
      template: 'dev',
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
  it('is a titled dialog with Create disabled until a card is picked, focus on the first card', async () => {
    setup();
    await ready();
    expect(screen.getByRole('dialog', { name: 'New agent' })).toBeVisible();
    expect(create()).toBeDisabled();
    expect(screen.getAllByRole('radio')[0]).toHaveFocus();
  });

  it('fills the suggested handle and title of a definition and defaults the model', async () => {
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
      template: 'dev',
      title: 'Developer',
      provider: 'anthropic',
      model: 'sonnet',
    });
    expect(onCreated).toHaveBeenCalledWith(CREATED);
  });

  it('blocks Create while a provider has no model', async () => {
    const { api } = setup();
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    expect(screen.getByRole('combobox', { name: 'Provider' })).toHaveValue('Anthropic');
    await pickOption('Provider', 'OpenAI');
    const model = screen.getByRole('combobox', { name: 'Model' });
    expect(model).toHaveValue('');
    expect(model).toHaveAccessibleDescription('Choose a model for this provider.');
    expect(create()).toBeDisabled();
    fireEvent.submit(create().closest('form') as HTMLFormElement);
    expect(api.createAgent).not.toHaveBeenCalled();
    await pickOption('Model', 'GPT-4o');
    await act(async () => fireEvent.click(create()));
    expect(api.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'openai', model: 'gpt-4o' }),
    );
  });

  it('keeps a handle the user edited when another card is picked', async () => {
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

  it('focuses a card on first open', async () => {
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
    createAgent.mockRejectedValueOnce(new ApiError(400, 'validation', 'too_many_actions'));
    await act(async () => fireEvent.click(create()));
    expect(screen.getByText(/more than 120 tool actions/)).toBeVisible();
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
    fireEvent.click(screen.getByRole('radio', { name: /Start from scratch/ }));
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
    fireEvent.click(screen.getByRole('checkbox', { name: '@worker-a' }));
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
    fireEvent.click(screen.getByRole('checkbox', { name: '@worker-a' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '@worker-b' }));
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

  it('lists the API definitions, then Start from scratch, and sends a custom key as template', async () => {
    const templates = makeTemplates(jest.fn().mockResolvedValue([...BUILTINS, WRITER]));
    const { api } = setup({}, [], { templates });
    await ready();
    const names = screen
      .getAllByRole('radio')
      .map((r) => r.querySelector('.role-card-name')?.textContent);
    expect(names).toEqual([...BUILTINS.map((t) => t.title), 'Writer', 'Start from scratch']);
    expect(screen.getByRole('radio', { name: /Writer/ })).toHaveTextContent('Writes the docs.');
    fireEvent.click(screen.getByRole('radio', { name: /Writer/ }));
    expect(handle()).toHaveValue('writer');
    await act(async () => fireEvent.click(create()));
    expect(api.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ handle: 'writer', template: WRITER.key, title: 'Writer' }),
    );
    expect(api.createAgent.mock.calls[0][0]).not.toHaveProperty('role');
  });

  it('preselects and focuses the definition it was opened with', async () => {
    const templates = makeTemplates(jest.fn().mockResolvedValue([...BUILTINS, WRITER]));
    setup({}, [], { templates, initialTemplate: WRITER.key });
    await ready();
    const writer = screen.getByRole('radio', { name: /Writer/ });
    expect(writer).toHaveAttribute('aria-checked', 'true');
    expect(writer).toHaveFocus();
    expect(handle()).toHaveValue('writer');
    expect(create()).toBeEnabled();
  });

  it('says while the definitions load, and on failure offers a retry and Start from scratch', async () => {
    const list = jest.fn().mockRejectedValueOnce(new ApiError(500, 'unknown'));
    const { api } = setup({}, [], { templates: makeTemplates(list) });
    expect(screen.getByText('Loading your agent definitions…')).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('radio')).toBeNull();
    const alert = await screen.findByText(/Could not load the agent definitions/);
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    const scratch = screen.getByRole('radio', { name: /Start from scratch/ });
    expect(scratch).toHaveFocus();
    fireEvent.click(scratch);
    await act(async () => fireEvent.click(create()));
    expect(api.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ handle: 'my-agent', role: 'custom' }),
    );
    list.mockResolvedValueOnce(BUILTINS);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('radio', { name: /Developer/ })).toBeVisible();
  });

  it('offers only Start from scratch without a definitions client', async () => {
    const props = { templates: undefined };
    setup({}, [], props);
    await screen.findByRole('combobox', { name: 'Model' });
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual([
      expect.stringContaining('Start from scratch'),
    ]);
  });
});
