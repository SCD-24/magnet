import { fireEvent, render, screen, within } from '@testing-library/react';
import { App } from '../App';
import type { ComputerApi } from '../computerApi';
import { makeApi } from '../test/appApi-harness';
import { makeAuth } from '../test/appHarness';
import { makeShared } from './sharedComputer-harness';

function renderApp(shared?: ReturnType<typeof makeShared>) {
  const api = makeApi([{ id: 'A1', handle: 'atlas', status: 'active' }]);
  // The chat reads the agent's reinstall offer through the agent client; it stays pending here.
  const pending = () => new Promise<never>(() => undefined);
  const agentApi = { listPackages: jest.fn(pending) } as unknown as ComputerApi;
  const computer = { api: agentApi, shared, streamUrl: 'ws://x', getToken: () => 'tok' };
  render(
    <App
      auth={makeAuth()}
      api={api as never}
      stream={() => () => undefined}
      newId={() => 'N1'}
      computer={computer}
    />,
  );
}

const menuButton = () => screen.findByRole('button', { name: /Account menu for sam$/ });

describe('Computer page from the account menu', () => {
  beforeEach(() => window.history.pushState({}, '', '/'));

  it('opens the page from the Settings page link and goes back with focus on the menu trigger', async () => {
    renderApp(makeShared());
    fireEvent.click(await menuButton());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    fireEvent.click(
      within(await screen.findByRole('navigation', { name: 'Settings' })).getByRole('link', {
        name: 'Shared computer',
      }),
    );
    const title = await screen.findByRole('heading', { name: 'Shared computer', level: 1 });
    expect(title).toHaveFocus();
    expect(window.location.pathname).toBe('/settings/shared-computer');
    fireEvent.click(screen.getByRole('link', { name: '← Chat' }));
    expect(screen.queryByRole('heading', { name: 'Shared computer', level: 1 })).toBeNull();
    expect(window.location.pathname).toBe('/');
    expect(await menuButton()).toHaveFocus();
  });

  it('offers no Computer item without the user-level client', async () => {
    renderApp();
    fireEvent.click(await menuButton());
    expect(screen.queryByRole('menuitem', { name: 'Computer' })).toBeNull();
  });
});
