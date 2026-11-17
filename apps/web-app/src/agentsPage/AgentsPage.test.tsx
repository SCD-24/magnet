import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from '../App';
import { ApiError, type Agent, type Api } from '../api';
import { makeApi } from '../test/appApi-harness';
import { BUILTIN_TEMPLATES, makeAgentTemplates, makeAuth } from '../test/appHarness';
import type { AgentTemplateItem } from './agentTemplatesApi';
import { AgentsPage } from './AgentsPage';

const ATLAS: Agent = {
  id: 'A1',
  handle: '@atlas',
  status: 'active',
  title: 'Assistant',
  description: 'Helps with everything.',
  version: 2,
};
const BOLT: Agent = { id: 'A2', handle: '@bolt', status: 'active', version: 5 };
const OLD: Agent = { id: 'A3', handle: '@old', status: 'archived', version: 1 };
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
const [, , DEV] = BUILTIN_TEMPLATES;
const CUSTOMIZED_DEV: AgentTemplateItem = { ...DEV, customized: true, title: 'Builder' };
const RESET_TEXT =
  'Restore the built-in definitions to their defaults? Your agents and your own definitions are not changed.';

function renderPage(templates = makeAgentTemplates([...BUILTIN_TEMPLATES, WRITER])) {
  const api = {
    archiveAgent: jest.fn().mockResolvedValue({ ...BOLT, status: 'archived', version: 6 }),
    deleteAgentPermanently: jest.fn().mockResolvedValue(undefined),
  };
  const props = {
    onUnauthorized: jest.fn(),
    onOpenAgent: jest.fn(),
    onNewAgent: jest.fn(),
    onCreateFrom: jest.fn(),
    onAgentPlaced: jest.fn(),
    onAgentRemoved: jest.fn(),
  };
  render(
    <AgentsPage
      templates={templates}
      api={api as unknown as Api}
      agents={[ATLAS, BOLT]}
      archivedAgents={[OLD]}
      defaultAgentId="A1"
      {...props}
    />,
  );
  return { api, templates, ...props };
}

const region = (name: string | RegExp): HTMLElement => screen.getByRole('region', { name });
const card = (name: RegExp): Promise<HTMLElement> => screen.findByRole('region', { name });
const dialog = (name: string): HTMLElement => screen.getByRole('dialog', { name });

function renderTemplates(templates?: ReturnType<typeof makeAgentTemplates>) {
  const result = renderPage(templates);
  fireEvent.click(screen.getByRole('tab', { name: 'Templates' }));
  return result;
}

const row = (name: string): HTMLElement => screen.getByText(name).closest('li') as HTMLElement;
const menuFor = (name: string): HTMLElement =>
  screen.getByRole('button', { name: `More actions for ${name}` });

describe('AgentsPage: tabs', () => {
  it('shows Your agents first and switches to Templates', async () => {
    renderPage();
    const tabs = screen.getAllByRole('tab').map((t) => t.textContent);
    expect(tabs).toEqual(['Your agents', 'Templates']);
    expect(screen.getByRole('tab', { name: 'Your agents' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.queryByRole('button', { name: 'Add definition' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Templates' }));
    expect(screen.getByRole('button', { name: 'Add definition' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'New agent' })).toBeNull();
    await card(/^Developer/);
  });
});

describe('AgentsPage: your agents', () => {
  it('lists each agent with its name, model and status, and focuses the title', () => {
    renderPage();
    expect(screen.getByRole('heading', { name: 'Agents', level: 1 })).toHaveFocus();
    const atlas = row('@atlas');
    expect(within(atlas).getByText('Default model')).toBeVisible();
    expect(within(atlas).getByText('active')).toBeVisible();
    expect(within(atlas).getByText(/default agent/i)).toBeVisible();
    expect(screen.getAllByRole('list', { name: 'Your agents' })[0].children).toHaveLength(2);
  });

  it('keeps archived agents in a collapsed group at the bottom', () => {
    renderPage();
    const group = screen.getByText('Archived (1)').closest('details') as HTMLDetailsElement;
    expect(group.open).toBe(false);
    expect(within(group).getByText('@old')).toBeInTheDocument();
    expect(group.previousElementSibling).toBe(screen.getByRole('list', { name: 'Your agents' }));
    expect(screen.getAllByRole('list', { name: 'Your agents' })[0]).not.toContainElement(group);
  });

  it('opens an agent from its row menu and starts a new one', () => {
    const { onOpenAgent, onNewAgent } = renderPage();
    fireEvent.click(menuFor('@bolt'));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Open', 'Remove']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open' }));
    expect(onOpenAgent).toHaveBeenCalledWith('A2');
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
    expect(onNewAgent).toHaveBeenCalledTimes(1);
  });

  it('removes an active agent by archiving it; the default agent has no Remove', async () => {
    const { api, onAgentPlaced } = renderPage();
    fireEvent.click(menuFor('@atlas'));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Open']);
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Open' }), { key: 'Escape' });
    expect(api.archiveAgent).not.toHaveBeenCalled();
    fireEvent.click(menuFor('@bolt'));
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' })));
    expect(api.archiveAgent).toHaveBeenCalledWith('A2', 5);
    expect(onAgentPlaced).toHaveBeenCalledWith(expect.objectContaining({ status: 'archived' }));
  });

  it('deletes an archived agent permanently after the typed confirmation', async () => {
    const { api, onAgentRemoved } = renderPage();
    fireEvent.click(screen.getByText('Archived (1)'));
    const del = within(row('@old')).getByRole('button', { name: 'Delete permanently…' });
    expect(del).toHaveClass('button-danger-text');
    fireEvent.click(del);
    const confirm = within(dialog('Delete agent permanently')).getByRole('button', {
      name: 'Delete agent',
    });
    fireEvent.change(screen.getByLabelText(/to confirm/), { target: { value: '@old' } });
    await act(async () => fireEvent.click(confirm));
    expect(api.deleteAgentPermanently).toHaveBeenCalledWith('A3');
    expect(onAgentRemoved).toHaveBeenCalledWith('A3');
    expect(screen.getByRole('heading', { name: 'Your agents' })).toHaveFocus();
  });
});

describe('AgentsPage: agent definitions', () => {
  it('lists built-in then custom definitions with their badges and actions', async () => {
    renderTemplates(makeAgentTemplates([BUILTIN_TEMPLATES[0], CUSTOMIZED_DEV, WRITER]));
    const builder = await card(/^Builder/);
    expect(
      screen.getByText(
        'Starting points for new agents. Editing one does not change agents you already have.',
      ),
    ).toBeVisible();
    expect(within(builder).getByText('Built-in')).toBeVisible();
    expect(within(builder).getByText('Customized')).toBeVisible();
    expect(within(builder).getByRole('button', { name: 'Reset to default' })).toBeVisible();
    const assistant = region(/^Assistant/);
    expect(within(assistant).queryByText('Customized')).toBeNull();
    expect(within(assistant).queryByRole('button', { name: 'Reset to default' })).toBeNull();
    const writer = region(/^Writer/);
    expect(within(writer).queryByText('Built-in')).toBeNull();
    expect(within(writer).getByRole('button', { name: 'Delete' })).toBeVisible();
    const titles = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(titles.slice(-3)).toEqual([
      'Assistant Built-in',
      'Builder Built-inCustomized',
      'Writer ',
    ]);
  });

  it('edits a built-in definition through the labelled editor and marks it customized', async () => {
    const templates = makeAgentTemplates();
    templates.updateTemplate.mockResolvedValue(CUSTOMIZED_DEV);
    renderTemplates(templates);
    fireEvent.click(within(await card(/^Developer/)).getByRole('button', { name: 'Edit' }));
    const editor = dialog('Edit Developer');
    const title = within(editor).getByLabelText('Title');
    expect(title).toHaveFocus();
    expect(title).toHaveAccessibleDescription(/of 80 characters/);
    expect(within(editor).getByLabelText('Instructions')).toHaveValue(DEV.instructions);
    fireEvent.change(title, { target: { value: 'Builder' } });
    await act(async () => fireEvent.click(within(editor).getByRole('button', { name: 'Save' })));
    expect(templates.updateTemplate).toHaveBeenCalledWith('dev', {
      title: 'Builder',
      description: DEV.description,
      instructions: DEV.instructions,
      setupKey: 'developer',
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(region(/^Builder/)).getByText('Customized')).toBeVisible();
    expect(screen.getByText('Builder was saved.')).toHaveAttribute('role', 'status');
  });

  it('resets a customized built-in definition after confirmation', async () => {
    const templates = makeAgentTemplates([CUSTOMIZED_DEV]);
    renderTemplates(templates);
    const builder = await card(/^Builder/);
    fireEvent.click(within(builder).getByRole('button', { name: 'Reset to default' }));
    templates.listTemplates.mockResolvedValue([DEV]);
    const confirm = dialog('Reset to default');
    expect(within(confirm).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await act(async () =>
      fireEvent.click(within(confirm).getByRole('button', { name: 'Reset to default' })),
    );
    expect(templates.deleteTemplate).toHaveBeenCalledWith('dev');
    expect(await card(/^Developer/)).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Agent definitions' })).toHaveFocus();
  });

  it('adds a definition, and says when the limit is reached', async () => {
    const templates = makeAgentTemplates();
    templates.createTemplate
      .mockRejectedValueOnce(new ApiError(409, 'conflict', 'template_limit'))
      .mockResolvedValueOnce(WRITER);
    renderTemplates(templates);
    await card(/^Developer/);
    fireEvent.click(screen.getByRole('button', { name: 'Add definition' }));
    const editor = dialog('Add definition');
    const save = within(editor).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.change(within(editor).getByLabelText('Title'), { target: { value: 'Writer' } });
    fireEvent.change(within(editor).getByLabelText('Instructions'), {
      target: { value: 'Write clear docs.' },
    });
    await act(async () => fireEvent.click(save));
    expect(within(editor).getByRole('alert')).toHaveTextContent('up to 50 of your own');
    await act(async () => fireEvent.click(save));
    expect(templates.createTemplate).toHaveBeenLastCalledWith({
      title: 'Writer',
      description: '',
      instructions: 'Write clear docs.',
    });
    expect(region(/^Writer/)).toBeVisible();
  });

  it('deletes a custom definition after confirmation', async () => {
    const templates = makeAgentTemplates([WRITER]);
    renderTemplates(templates);
    fireEvent.click(within(await card(/^Writer/)).getByRole('button', { name: 'Delete' }));
    templates.listTemplates.mockResolvedValue([]);
    const confirm = dialog('Delete definition');
    await act(async () => fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' })));
    expect(templates.deleteTemplate).toHaveBeenCalledWith(WRITER.key);
    expect(screen.queryByRole('region', { name: /^Writer/ })).toBeNull();
    expect(screen.getByText('Writer was deleted.')).toBeVisible();
  });

  it('resets defaults after the exact confirmation and keeps the custom definitions', async () => {
    const templates = makeAgentTemplates([CUSTOMIZED_DEV, WRITER]);
    renderTemplates(templates);
    await card(/^Builder/);
    fireEvent.click(screen.getByRole('button', { name: 'Reset defaults' }));
    const confirm = dialog('Reset defaults');
    expect(within(confirm).getByText(RESET_TEXT)).toBeVisible();
    templates.listTemplates.mockResolvedValue([DEV, WRITER]);
    await act(async () =>
      fireEvent.click(within(confirm).getByRole('button', { name: 'Reset defaults' })),
    );
    expect(templates.resetDefaults).toHaveBeenCalledTimes(1);
    expect(templates.deleteTemplate).not.toHaveBeenCalled();
    expect(await card(/^Developer/)).toBeVisible();
    expect(region(/^Writer/)).toBeVisible();
    expect(screen.queryByRole('region', { name: /^Builder/ })).toBeNull();
  });

  it('creates an agent from a definition', async () => {
    const { onCreateFrom } = renderTemplates();
    const writer = await card(/^Writer/);
    fireEvent.click(within(writer).getByRole('button', { name: 'Create agent from this' }));
    expect(onCreateFrom).toHaveBeenCalledWith(WRITER.key);
  });

  it('shows an error with retry when loading fails', async () => {
    const templates = makeAgentTemplates();
    templates.listTemplates.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    renderTemplates(templates);
    expect(await screen.findByText('Could not load the agent definitions.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await card(/^Developer/)).toBeVisible();
  });
});

describe('Agents page in the app', () => {
  function renderApp(templates = makeAgentTemplates([...BUILTIN_TEMPLATES, WRITER])) {
    const api = makeApi([ATLAS]);
    render(
      <App
        auth={makeAuth()}
        api={api as never}
        stream={() => () => undefined}
        newId={() => 'N1'}
        system={{ getGuidance: jest.fn() } as never}
        tools={{ listTools: jest.fn().mockResolvedValue([]) } as never}
        agentTemplates={templates}
      />,
    );
    return api;
  }

  afterEach(() => window.history.pushState({}, '', '/'));

  it('opens from the Settings page link and goes back', async () => {
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: /Account menu for sam$/ }));
    const items = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(items).toEqual(['Settings', 'Sign out']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    fireEvent.click(
      within(await screen.findByRole('navigation', { name: 'Settings' })).getByRole('link', {
        name: 'Agents',
      }),
    );
    expect(await screen.findByRole('heading', { name: 'Agents', level: 1 })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/settings/agents');
    fireEvent.click(screen.getByRole('link', { name: '← Chat' }));
    expect(screen.queryByRole('heading', { name: 'Agents', level: 1 })).toBeNull();
    expect(window.location.pathname).toBe('/');
  });

  it('opens the New agent modal with the definition preselected', async () => {
    window.history.pushState({}, '', '/settings/agents');
    renderApp();
    fireEvent.click(await screen.findByRole('tab', { name: 'Templates' }));
    const writer = await card(/^Writer/);
    fireEvent.click(within(writer).getByRole('button', { name: 'Create agent from this' }));
    const modal = await screen.findByRole('dialog', { name: 'New agent' });
    const picked = await within(modal).findByRole('radio', { name: /Writer/ });
    expect(picked).toHaveAttribute('aria-checked', 'true');
    expect(within(modal).getByLabelText('Handle')).toHaveValue('writer');
  });

  it('leaves the page when an agent is opened', async () => {
    window.history.pushState({}, '', '/settings/agents');
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for @atlas' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open' }));
    expect(screen.queryByRole('heading', { name: 'Agents', level: 1 })).toBeNull();
    expect(window.location.pathname).toBe('/');
  });
});
