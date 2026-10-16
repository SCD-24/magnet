import { act, fireEvent, render, screen } from '@testing-library/react';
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

async function renderChat(onAgentChanged = jest.fn()): Promise<void> {
  const api = {
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    setAgentModel: jest.fn().mockResolvedValue(readFixture('set-model.200.json')),
    getThreadEvents: jest.fn().mockResolvedValue({ events: [], nextAfter: null }),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
  } as unknown as Api;
  await act(async () => {
    render(
      <ChatView
        agents={[ATLAS, BOLT]}
        api={api}
        stream={() => () => undefined}
        newId={() => 'ID'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        onAgentChanged={onAgentChanged}
      />,
    );
  });
}

function header() {
  return {
    name: screen.getByRole('button', { name: '@atlas', expanded: false }),
    badge: screen.getByRole('button', { name: 'Model: Default model' }),
  };
}

afterEach(() => {
  delete (window as { matchMedia?: unknown }).matchMedia;
});

describe('ChatView agent panel (desktop)', () => {
  beforeEach(() => stubMatchMedia(false));

  it('opens from the name and from the badge and toggles aria-expanded', async () => {
    await renderChat();
    const { name, badge } = header();
    fireEvent.click(name);
    expect(screen.getByRole('complementary', { name: '@atlas details' })).toBeInTheDocument();
    expect(name).toHaveAttribute('aria-expanded', 'true');
    expect(badge).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(badge);
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(badge).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(badge);
    expect(screen.getByRole('complementary', { name: '@atlas details' })).toBeInTheDocument();
    await screen.findByRole('combobox', { name: 'Model' });
  });

  it('toggles with Ctrl+Shift+I', async () => {
    await renderChat();
    fireEvent.keyDown(document, { key: 'I', ctrlKey: true, shiftKey: true });
    expect(screen.getByRole('complementary')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'I', ctrlKey: true, shiftKey: true });
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });

  it('closes with X and returns focus to the clicked trigger', async () => {
    await renderChat();
    const { badge } = header();
    badge.focus();
    fireEvent.click(badge);
    fireEvent.click(screen.getByRole('button', { name: 'Close agent panel' }));
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(badge).toHaveFocus();
  });

  it('closes with Escape and returns focus to the clicked trigger', async () => {
    await renderChat();
    const { name } = header();
    name.focus();
    fireEvent.click(name);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', bubbles: true });
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(name).toHaveFocus();
  });

  it('stays open and follows the agent selected in the rail', async () => {
    await renderChat();
    fireEvent.click(header().name);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '@bolt' }));
    });
    expect(screen.getByRole('complementary', { name: '@bolt details' })).toBeInTheDocument();
    expect(screen.getByLabelText('Conversation with @bolt')).toBeInTheDocument();
  });
});

describe('ChatView agent panel model section', () => {
  beforeEach(() => stubMatchMedia(false));

  it('opens from the badge on the focused Model section', async () => {
    await renderChat();
    await act(async () => {
      fireEvent.click(header().badge);
    });
    const heading = screen.getByRole('heading', { name: 'Model for @atlas' });
    expect(screen.getByRole('region', { name: 'Model for @atlas' })).toBeInTheDocument();
    expect(heading).toHaveFocus();
  });

  it('opens from the name with the section shown and focus on Close', async () => {
    await renderChat();
    await act(async () => {
      fireEvent.click(header().name);
    });
    expect(screen.getByRole('region', { name: 'Model for @atlas' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close agent panel' })).toHaveFocus();
  });

  it('follows the agent selected in the rail', async () => {
    await renderChat();
    await act(async () => {
      fireEvent.click(header().badge);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '@bolt' }));
    });
    expect(screen.getByRole('region', { name: 'Model for @bolt' })).toBeInTheDocument();
  });

  it('reports a saved pin through onAgentChanged', async () => {
    const onAgentChanged = jest.fn();
    await renderChat(onAgentChanged);
    await act(async () => {
      fireEvent.click(header().badge);
    });
    const select = await screen.findByRole('combobox', { name: 'Model' });
    fireEvent.change(select, { target: { value: JSON.stringify(['openai', 'gpt-4o']) } });
    fireEvent.click(screen.getByRole('button', { name: 'Save model' }));
    await screen.findByText('Model saved.');
    expect(onAgentChanged).toHaveBeenCalledWith(
      'A1',
      expect.objectContaining({ model_id: 'gpt-4o' }),
    );
  });
});

describe('ChatView agent panel placeholder sections', () => {
  beforeEach(() => stubMatchMedia(false));

  it('renders Model, Routines and Computer in that order', async () => {
    await renderChat();
    await act(async () => {
      fireEvent.click(header().name);
    });
    const names = screen
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent ?? '');
    expect(names[0]).toBe('Model for @atlas');
    expect(names[1]).toMatch(/^Routines/);
    expect(names[2]).toMatch(/^Computer/);
  });
});

describe('ChatView agent panel (narrow)', () => {
  beforeEach(() => stubMatchMedia(true));

  it('opens a modal dialog with a back button that traps Tab', async () => {
    await renderChat();
    fireEvent.click(header().name);
    const dialog = screen.getByRole('dialog', { name: '@atlas details' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const back = screen.getByRole('button', { name: 'Back to conversation' });
    expect(back).toHaveFocus();
    fireEvent.keyDown(back, { key: 'Tab', shiftKey: true });
    const last = screen.getByRole('button', { name: 'Computer' });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(back).toHaveFocus();
    fireEvent.click(back);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
