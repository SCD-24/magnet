import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { readFixture } from '../test/contractFixtures';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };

function stubMatchMedia(matches: boolean): void {
  window.matchMedia = jest.fn().mockImplementation(() => ({
    matches,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as never;
}

async function renderChat() {
  const api = {
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
  };
  await act(async () => {
    render(
      <ChatView
        agents={[ATLAS, BOLT]}
        api={api as unknown as Api}
        stream={() => () => undefined}
        newId={() => 'ID'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        onAgentChanged={jest.fn()}
      />,
    );
  });
}

const menuButton = () => screen.getByRole('button', { name: 'Open agent list' });

afterEach(() => {
  delete (window as { matchMedia?: unknown }).matchMedia;
});

describe('ChatView agent drawer (mobile)', () => {
  beforeEach(() => stubMatchMedia(true));

  it('keeps the rail out of the page until the menu button opens the drawer', async () => {
    await renderChat();
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(menuButton()).toHaveAttribute('aria-expanded', 'false');
    expect(menuButton()).toHaveAttribute('aria-controls', 'rail-drawer');
    fireEvent.click(menuButton());
    const dialog = screen.getByRole('dialog', { name: 'Agents' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(menuButton()).toHaveAttribute('aria-expanded', 'true');
  });

  it('closes on Escape and returns focus to the menu button', async () => {
    await renderChat();
    menuButton().focus();
    fireEvent.click(menuButton());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Agents' })).toBeNull();
    expect(menuButton()).toHaveFocus();
  });

  it('closes on a scrim press and returns focus to the menu button', async () => {
    await renderChat();
    menuButton().focus();
    fireEvent.click(menuButton());
    fireEvent.click(document.querySelector('.rail-drawer-scrim') as HTMLElement);
    expect(screen.queryByRole('dialog', { name: 'Agents' })).toBeNull();
    expect(menuButton()).toHaveFocus();
  });

  it('selecting an agent switches the header, closes the drawer and refocuses the menu button', async () => {
    await renderChat();
    menuButton().focus();
    fireEvent.click(menuButton());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /@bolt/ }));
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Agents' })).toBeNull());
    expect(screen.getByRole('heading', { name: '@bolt' })).toBeInTheDocument();
    expect(menuButton()).toHaveFocus();
  });
});

describe('ChatView Jump to in the drawer (mobile)', () => {
  beforeEach(() => stubMatchMedia(true));

  it('closes the drawer and opens the switcher', async () => {
    await renderChat();
    fireEvent.click(menuButton());
    fireEvent.click(screen.getByRole('button', { name: 'Jump to\u2026' }));
    expect(screen.queryByRole('dialog', { name: 'Agents' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Jump to' })).toBeInTheDocument();
  });
});

describe('ChatView without a drawer (wide)', () => {
  beforeEach(() => stubMatchMedia(false));

  it('shows the rail and no menu button', async () => {
    await renderChat();
    expect(screen.queryByRole('button', { name: 'Open agent list' })).toBeNull();
    expect(screen.getByRole('navigation')).toBeInTheDocument();
  });
});
