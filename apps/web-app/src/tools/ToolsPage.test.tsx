import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../App';
import { ApiError, errorOf } from '../api';
import { makeApi } from '../test/appApi-harness';
import { makeAuth } from '../test/appHarness';
import { ToolsPage } from './ToolsPage';
import type { ToolItem, ToolsApi } from './toolsApi';

const REQUEST_URL = 'https://example.test/issues/new?template=tool-request.yml';
const SEARCH: ToolItem = {
  id: 'web_search',
  name: 'web',
  displayName: 'Web search',
  description: 'Look things up on the web.',
  actions: [
    { name: 'search', description: 'Runs a search.', risk: 'read' },
    { name: 'buy', description: 'Buys a thing.', risk: 'spend' },
  ],
  includeInNewAgents: true,
  default: true,
};
const MAIL: ToolItem = {
  ...SEARCH,
  id: 'mail',
  name: 'mail',
  displayName: 'Mail',
  actions: [{ name: 'send', description: 'Sends mail.', risk: 'write-irreversible' }],
};

function makeTools(tools: ToolItem[] = [SEARCH, MAIL]) {
  return {
    listTools: jest.fn().mockResolvedValue(tools),
    setIncluded: jest.fn(),
    resetTool: jest.fn().mockResolvedValue(undefined),
  } satisfies Record<keyof ToolsApi, jest.Mock>;
}

async function renderPage(api = makeTools()) {
  const onUnauthorized = jest.fn();
  render(<ToolsPage api={api} onUnauthorized={onUnauthorized} requestUrl={REQUEST_URL} />);
  const card = await screen.findByRole('region', { name: 'Web search' });
  const toggle = within(card).getByRole('switch', { name: 'Web search: New agents get this' });
  return { api, onUnauthorized, card, toggle };
}

describe('ToolsPage', () => {
  it('lists each tool as a row with an h3, its switch, actions and plain risk labels', async () => {
    const { card, toggle } = await renderPage();
    expect(screen.getByRole('heading', { name: 'Tools', level: 1 })).toBeInTheDocument();
    expect(screen.getByText(/Choose which ones new agents get\./)).toBeInTheDocument();
    expect(within(card).getByText('Look things up on the web.')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(toggle).toHaveAccessibleName('Web search: New agents get this');
    const mailSwitch = within(screen.getByRole('region', { name: 'Mail' })).getByRole('switch');
    expect(mailSwitch).toHaveAccessibleName('Mail: New agents get this');
    expect(within(card).getByRole('heading', { name: 'Web search', level: 3 })).toBeInTheDocument();
    expect(within(card).getByText('Only reads')).toBeInTheDocument();
    expect(within(card).getByText('Costs money')).toBeInTheDocument();
    const mail = screen.getByRole('region', { name: 'Mail' });
    expect(within(mail).getByText('Changes that cannot be undone')).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: 'Reset to default' })).toBeNull();
  });

  it('searches tools by name or nested action and shows live action budget', async () => {
    await renderPage();
    expect(screen.getByText('3 / 120')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search tools' }), {
      target: { value: 'send' },
    });
    expect(screen.queryByRole('region', { name: 'Web search' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Mail' })).toBeInTheDocument();
  });

  it('gives tools sharing a model-facing name distinct headings', async () => {
    const fetchTool: ToolItem = { ...SEARCH, id: 'web_fetch', displayName: 'Web fetch' };
    await renderPage(makeTools([fetchTool, SEARCH]));
    const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual(['Web fetch', 'Web search']);
    const rows = screen.getAllByRole('region').map((r) => r.getAttribute('aria-labelledby'));
    expect(rows).toEqual(['tool-web_fetch', 'tool-web_search']);
    expect(screen.getAllByRole('switch')).toHaveLength(2);
  });

  it('turns a tool off, disables the switch while saving and keeps focus on it', async () => {
    const { api, card, toggle } = await renderPage();
    let finish: (tool: ToolItem) => void = () => undefined;
    api.setIncluded.mockReturnValue(new Promise<ToolItem>((resolve) => (finish = resolve)));
    toggle.focus();
    fireEvent.click(toggle);
    expect(toggle).toBeDisabled();
    finish({ ...SEARCH, includeInNewAgents: false });
    expect(await within(card).findByText(/will not be included in new agents/)).toHaveAttribute(
      'role',
      'status',
    );
    expect(api.setIncluded).toHaveBeenCalledWith('web_search', false);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveFocus();
    expect(within(card).getByText('Default: On')).toBeInTheDocument();
  });

  it('turns a tool back on', async () => {
    const off = { ...SEARCH, includeInNewAgents: false };
    const { api, toggle } = await renderPage(makeTools([off]));
    api.setIncluded.mockResolvedValue(SEARCH);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    expect(api.setIncluded).toHaveBeenCalledWith('web_search', true);
  });

  it('reverts the switch and shows an error when saving fails', async () => {
    const { api, card, toggle } = await renderPage();
    api.setIncluded.mockRejectedValue(new ApiError(500, 'unknown'));
    fireEvent.click(toggle);
    expect(await within(card).findByRole('alert')).toHaveTextContent(/Could not save/);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
  });

  it('explains a toggle refused for too many actions, without the server text', async () => {
    const { api, card, toggle } = await renderPage();
    api.setIncluded.mockRejectedValue(
      errorOf(400, { code: 'too_many_actions', error: 'server text' }),
    );
    fireEvent.click(toggle);
    const alert = await within(card).findByRole('alert');
    expect(alert).toHaveTextContent(
      'New agents can start with at most 120 tool actions. Turn another tool off first.',
    );
    expect(alert).not.toHaveTextContent('server text');
    expect(toggle).toHaveAttribute('aria-checked', 'true');
  });

  it('keeps the save text for other refusals', async () => {
    const { api, card, toggle } = await renderPage();
    api.setIncluded.mockRejectedValue(errorOf(400, { code: 'validation', error: 'server text' }));
    fireEvent.click(toggle);
    expect(await within(card).findByRole('alert')).toHaveTextContent(/Could not save/);
    expect(within(card).queryByText(/server text/)).toBeNull();
  });

  it('resets to the default and returns focus to the switch', async () => {
    const off = { ...SEARCH, includeInNewAgents: false };
    const { api, card, toggle } = await renderPage(makeTools([off]));
    fireEvent.click(within(card).getByRole('button', { name: 'Reset to default' }));
    expect(await within(card).findByText('Web search reset to default.')).toHaveAttribute(
      'role',
      'status',
    );
    expect(api.resetTool).toHaveBeenCalledWith('web_search');
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(within(card).queryByRole('button', { name: 'Reset to default' })).toBeNull();
    expect(toggle).toHaveFocus();
  });

  it('disables reset while a toggle is saving', async () => {
    const { api, card, toggle } = await renderPage();
    let finish: (tool: ToolItem) => void = () => undefined;
    api.setIncluded.mockReturnValue(new Promise<ToolItem>((resolve) => (finish = resolve)));
    fireEvent.click(toggle);
    const reset = within(card).getByRole('button', { name: 'Reset to default' });
    expect(reset).toBeDisabled();
    finish({ ...SEARCH, includeInNewAgents: false });
    await waitFor(() => expect(reset).toBeEnabled());
  });

  it('disables the switch and reset while a reset is saving', async () => {
    const off = { ...SEARCH, includeInNewAgents: false };
    const { api, card, toggle } = await renderPage(makeTools([off]));
    let finish: () => void = () => undefined;
    api.resetTool.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    const reset = within(card).getByRole('button', { name: 'Reset to default' });
    fireEvent.click(reset);
    expect(reset).toBeDisabled();
    expect(toggle).toBeDisabled();
    finish();
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toHaveFocus();
  });

  it('shows an error and keeps the choice when a reset fails', async () => {
    const off = { ...SEARCH, includeInNewAgents: false };
    const { api, card, toggle } = await renderPage(makeTools([off]));
    api.resetTool.mockRejectedValue(new ApiError(500, 'unknown'));
    fireEvent.click(within(card).getByRole('button', { name: 'Reset to default' }));
    expect(await within(card).findByRole('alert')).toHaveTextContent(/Could not reset/);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });

  it('shows an error with retry when loading fails', async () => {
    const api = makeTools();
    api.listTools.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    render(<ToolsPage api={api} onUnauthorized={jest.fn()} requestUrl={REQUEST_URL} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load/);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('region', { name: 'Web search' })).toBeInTheDocument();
  });

  it('signs out through onUnauthorized when the session expired', async () => {
    const api = makeTools();
    api.listTools.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const onUnauthorized = jest.fn();
    render(<ToolsPage api={api} onUnauthorized={onUnauthorized} requestUrl={REQUEST_URL} />);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });

  it('links to the request page in a new tab', async () => {
    await renderPage();
    const link = screen.getByRole('link', { name: 'Request a tool (opens in a new tab)' });
    expect(link.closest('footer')).not.toBeNull();
    expect(link).toHaveAttribute('href', REQUEST_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('opens from the Settings page link and goes back', async () => {
    const api = makeApi([{ id: 'A1', handle: 'atlas', status: 'active' }]);
    render(
      <App
        auth={makeAuth()}
        api={api as never}
        stream={() => () => undefined}
        newId={() => 'N1'}
        tools={makeTools()}
        toolRequestUrl={REQUEST_URL}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Account menu for sam$/ }));
    const items = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(items).toEqual(['Settings', 'Sign out']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    fireEvent.click(
      within(await screen.findByRole('navigation', { name: 'Settings' })).getByRole('link', {
        name: 'Tools',
      }),
    );
    expect(await screen.findByRole('heading', { name: 'Tools', level: 1 })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/settings/tools');
    fireEvent.click(screen.getByRole('link', { name: '← Chat' }));
    expect(screen.queryByRole('heading', { name: 'Tools', level: 1 })).toBeNull();
    expect(window.location.pathname).toBe('/');
  });
});
