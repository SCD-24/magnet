import { fireEvent, render, screen, within } from '@testing-library/react';
import { App } from './App';
import type { Agent } from './api';
import { makeApi } from './test/appApi-harness';
import { makeAuth } from './test/appHarness';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };

/** A client whose every call stays pending: enough for each page to show its header. */
function pendingClient(): never {
  const handler: ProxyHandler<object> = {
    get: (_target, key) => (key === 'then' ? undefined : () => new Promise(() => undefined)),
  };
  return new Proxy({}, handler) as never;
}

function renderAll(isAdmin = true) {
  const api = makeApi([ATLAS]);
  api.getMe.mockResolvedValue({ userId: 'U', username: 'sam', defaultAgentId: null, isAdmin });
  render(
    <App
      auth={makeAuth()}
      api={api as never}
      stream={() => () => undefined}
      newId={() => 'N1'}
      system={pendingClient()}
      admin={pendingClient()}
      computer={{
        api: pendingClient(),
        shared: pendingClient(),
        streamUrl: 'ws://x',
        getToken: () => 'tok',
      }}
      agentTemplates={pendingClient()}
      skills={pendingClient()}
      brain={pendingClient()}
      tools={pendingClient()}
      connections={pendingClient()}
    />,
  );
}

const nav = () => screen.getByRole('navigation', { name: 'Settings' });

describe('old page paths', () => {
  it.each([
    ['/system', '/settings/agent-guidance', 'Agent guidance'],
    ['/computer', '/settings/shared-computer', 'Shared computer'],
    ['/admin', '/settings/people', 'People'],
    ['/agents', '/settings/agents', 'Agents'],
    ['/skills', '/settings/skills', 'Skills'],
    ['/tools', '/settings/tools', 'Tools'],
    ['/connections', '/settings/connections', 'Connections'],
    ['/brain', '/settings/lessons', 'Lessons'],
  ])('%s shows the page under the settings shell at %s', async (old, path, title) => {
    window.history.replaceState({}, '', old);
    renderAll();
    expect(await screen.findByRole('heading', { name: title, level: 1 })).toBeVisible();
    expect(window.location.pathname).toBe(path);
    expect(nav().querySelector('[aria-current="page"]')).toHaveAttribute('href', path);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps a lesson named in the old Brain address', async () => {
    window.history.replaceState({}, '', '/brain#lesson-L1');
    renderAll();
    await screen.findByRole('heading', { name: 'Lessons', level: 1 });
    expect(window.location.pathname + window.location.hash).toBe('/settings/lessons#lesson-L1');
  });
});

describe('the settings shell in the app', () => {
  it('lists every offered page, grouped, with People for admins only', async () => {
    window.history.replaceState({}, '', '/settings/account');
    renderAll(false);
    await screen.findByRole('heading', { name: 'Account', level: 1 });
    const labels = within(nav())
      .getAllByRole('link')
      .map((link) => link.textContent);
    expect(labels).toEqual([
      '← Chat',
      'Account',
      'Appearance',
      'Agents',
      'Usage',
      'Skills',
      'Tools',
      'Connections',
      'Lessons',
      'Shared computer',
      'Agent guidance',
      'About',
    ]);
  });

  it('moves between pages from the sidebar and keeps the address in step', async () => {
    window.history.replaceState({}, '', '/settings/account');
    renderAll();
    await screen.findByRole('heading', { name: 'Account', level: 1 });
    fireEvent.click(within(nav()).getByRole('link', { name: 'Tools' }));
    expect(await screen.findByRole('heading', { name: 'Tools', level: 1 })).toBeVisible();
    expect(window.location.pathname).toBe('/settings/tools');
    expect(screen.queryByRole('heading', { name: 'Account', level: 1 })).toBeNull();
    fireEvent.click(within(nav()).getByRole('link', { name: '← Chat' }));
    expect(await screen.findByLabelText('Conversation with @atlas')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
  });

  it('leaves the chat showing at a page whose client is not given', async () => {
    window.history.replaceState({}, '', '/settings/tools');
    render(
      <App
        auth={makeAuth()}
        api={makeApi([ATLAS]) as never}
        stream={() => () => undefined}
        newId={() => 'N1'}
      />,
    );
    expect(await screen.findByLabelText('Conversation with @atlas')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Settings' })).toBeNull();
  });
});
