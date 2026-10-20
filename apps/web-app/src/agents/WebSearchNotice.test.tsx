import type { ReactElement } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '../api';
import { SettingsOpenerProvider } from '../settingsOpener';
import { WebSearchNotice } from './WebSearchNotice';

const AGENT = { id: 'A1', version: 1 };
const TOOL = {
  tool_id: 'web_search',
  version: 1,
  actions: ['search'],
  name: 'Web search',
  description: '',
};
const OFF = { available: true, connected: false, keyHint: null };

interface Over {
  tools?: unknown[];
  webSearch?: unknown;
  onOpenSettings?: () => void;
  wrap?: (ui: ReactElement) => ReactElement;
}

function setup(over: Over = {}) {
  const api = {
    getAgentTools: jest.fn().mockResolvedValue({ version: 1, tools: over.tools ?? [TOOL] }),
    listModelProviders: jest.fn().mockResolvedValue({
      providers: [],
      ...(over.webSearch === null ? {} : { webSearch: over.webSearch ?? OFF }),
    }),
  };
  const notice = (
    <WebSearchNotice
      api={api as never}
      agent={AGENT}
      onUnauthorized={jest.fn()}
      onOpenSettings={over.onOpenSettings}
    />
  );
  render(over.wrap ? over.wrap(notice) : notice);
  return { api };
}

describe('WebSearchNotice', () => {
  it('says Web search is off with an Add key link when the agent has it but no key', async () => {
    setup();
    expect(await screen.findByText(/Web search is off/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Add key' })).toHaveAttribute(
      'href',
      '/settings#web-search',
    );
  });

  it('opens Settings in the app on a plain click', async () => {
    const onOpenSettings = jest.fn();
    setup({ onOpenSettings });
    const link = await screen.findByRole('link', { name: 'Add key' });
    expect(fireEvent.click(link)).toBe(false);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('opens Settings at the web search row when the app provides an opener', async () => {
    const openAt = jest.fn();
    const onOpenSettings = jest.fn();
    setup({
      onOpenSettings,
      wrap: (ui) => <SettingsOpenerProvider value={openAt}>{ui}</SettingsOpenerProvider>,
    });
    const link = await screen.findByRole('link', { name: 'Add key' });
    expect(fireEvent.click(link)).toBe(false);
    expect(openAt).toHaveBeenCalledWith({ tab: 'account', row: 'web-search' });
    expect(onOpenSettings).not.toHaveBeenCalled();
  });

  it('titles the section Web search and does not announce itself', async () => {
    setup();
    expect(await screen.findByRole('heading', { name: 'Web search' })).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it.each<[string, Over]>([
    ['the user has a key', { webSearch: { ...OFF, connected: true } }],
    ['the agent has no web search tool', { tools: [{ ...TOOL, tool_id: 'web_fetch' }] }],
    ['the web search tool is unavailable', { tools: [{ ...TOOL, available: false }] }],
    ['the deployment has no search provider', { webSearch: { ...OFF, available: false } }],
    ['the server does not report web search', { webSearch: null }],
  ])('shows nothing when %s', async (_name, over) => {
    const { api } = setup(over);
    await waitFor(() => expect(api.listModelProviders).toHaveBeenCalled());
    await waitFor(() => expect(api.getAgentTools).toHaveBeenCalled());
    expect(screen.queryByText(/Web search is off/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('shows nothing when a load fails', async () => {
    const api = {
      getAgentTools: jest.fn().mockRejectedValue(new ApiError(500, 'unknown')),
      listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    };
    render(<WebSearchNotice api={api as never} agent={AGENT} onUnauthorized={jest.fn()} />);
    await waitFor(() => expect(api.getAgentTools).toHaveBeenCalled());
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('signs out when the session ended', async () => {
    const api = {
      getAgentTools: jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized')),
      listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    };
    const onUnauthorized = jest.fn();
    render(<WebSearchNotice api={api as never} agent={AGENT} onUnauthorized={onUnauthorized} />);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});
