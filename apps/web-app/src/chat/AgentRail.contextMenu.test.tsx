import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Agent } from '../api';
import { installPointerEvent } from '../test/installPointerEvent';
import { AgentRail } from './AgentRail';
import { LONG_PRESS_MS } from './useRowContextMenu';

const BOLT = { id: '1', handle: 'bolt', status: 'active' } as Agent;
const ATLAS = { id: '2', handle: 'atlas', status: 'active' } as Agent;
const TOUCH = { pointerType: 'touch', clientX: 3, clientY: 4 };

function setup(canHide = true) {
  const handlers = {
    onSelect: jest.fn(),
    onOpenDetails: jest.fn(),
    onMarkRead: jest.fn(),
    onHide: jest.fn(),
    canHide: jest.fn().mockReturnValue(canHide),
  };
  const view = render(
    <AgentRail agents={[BOLT, ATLAS]} selectedId="1" unreadIds={new Set(['2'])} {...handlers} />,
  );
  return { ...handlers, ...view };
}

const nav = () => within(screen.getByRole('navigation', { name: 'Agents' }));
const row = (name: string) => nav().getByRole('button', { name });
const item = (name: string) => screen.getByRole('menuitem', { name });

beforeAll(installPointerEvent);

describe('AgentRail context menu opening', () => {
  it('marks rows with data-agent-id, aria-haspopup and data-unread', () => {
    setup();
    expect(row('@bolt')).toHaveAttribute('data-agent-id', '1');
    expect(row('@bolt')).toHaveAttribute('aria-haspopup', 'menu');
    expect(row('@bolt')).not.toHaveAttribute('data-unread');
    expect(row('@atlas')).toHaveAttribute('data-unread', '');
  });

  it('opens on contextmenu with a menu of three menuitems', () => {
    setup();
    fireEvent.contextMenu(row('@atlas'), { clientX: 7, clientY: 8 });
    expect(screen.getByRole('menu', { name: 'Agent actions' })).toHaveStyle({
      left: '7px',
      top: '8px',
    });
    expect(screen.getAllByRole('menuitem')).toHaveLength(3);
    expect(item('Open details')).toHaveFocus();
  });

  it('opens from Shift+F10 and the ContextMenu key on the focused row', () => {
    setup();
    row('@bolt').focus();
    fireEvent.keyDown(row('@bolt'), { key: 'F10', shiftKey: true });
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.keyDown(row('@bolt'), { key: 'ContextMenu' });
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('has no menu when no row action is given', () => {
    render(<AgentRail agents={[BOLT]} selectedId="1" onSelect={jest.fn()} />);
    fireEvent.contextMenu(row('@bolt'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(row('@bolt')).not.toHaveAttribute('aria-haspopup');
  });
});

describe('AgentRail context menu of a hidden agent', () => {
  it('reads Show in sidebar and calls onUnhide', () => {
    const onUnhide = jest.fn();
    render(
      <AgentRail
        agents={[BOLT]}
        hiddenAgents={[ATLAS]}
        selectedId="1"
        onSelect={jest.fn()}
        onMarkRead={jest.fn()}
        onUnhide={onUnhide}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Hidden (1)' }));
    fireEvent.contextMenu(row('@atlas'));
    expect(screen.queryByRole('menuitem', { name: 'Hide from sidebar' })).toBeNull();
    fireEvent.click(item('Show in sidebar'));
    expect(onUnhide).toHaveBeenCalledWith('2');
  });

  it('reads Show in sidebar for an agent in hiddenIds but not in the hiddenAgents list', () => {
    const onUnhide = jest.fn();
    render(
      <AgentRail
        agents={[BOLT, ATLAS]}
        hiddenIds={new Set(['2'])}
        selectedId="2"
        onSelect={jest.fn()}
        onMarkRead={jest.fn()}
        onUnhide={onUnhide}
        onHide={jest.fn()}
      />,
    );
    fireEvent.contextMenu(row('@atlas'));
    expect(screen.queryByRole('menuitem', { name: 'Hide from sidebar' })).toBeNull();
    fireEvent.click(item('Show in sidebar'));
    expect(onUnhide).toHaveBeenCalledWith('2');
  });
});

describe('AgentRail context menu actions and focus', () => {
  it('calls the handlers with the row id and the row as opener', () => {
    const h = setup();
    fireEvent.contextMenu(row('@atlas'));
    fireEvent.click(item('Open details'));
    expect(h.onOpenDetails).toHaveBeenCalledWith('2', row('@atlas'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.contextMenu(row('@atlas'));
    fireEvent.click(item('Hide from sidebar'));
    expect(h.onHide).toHaveBeenCalledWith('2');
  });

  it('Mark read calls the handler and refocuses the row', () => {
    const h = setup();
    fireEvent.contextMenu(row('@atlas'));
    fireEvent.click(item('Mark read'));
    expect(h.onMarkRead).toHaveBeenCalledWith('2');
    expect(row('@atlas')).toHaveFocus();
  });

  it('Escape closes the menu and returns focus to the row', () => {
    setup();
    fireEvent.contextMenu(row('@atlas'));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(row('@atlas')).toHaveFocus();
  });

  it('an outside pointerdown closes the menu without moving focus to the row', () => {
    setup();
    fireEvent.contextMenu(row('@atlas'));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(row('@atlas')).not.toHaveFocus();
  });

  it('disables Hide when the row cannot be hidden', () => {
    const h = setup(false);
    fireEvent.contextMenu(row('@bolt'));
    expect(h.canHide).toHaveBeenCalledWith('1');
    expect(item('Hide from sidebar')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(item('Hide from sidebar'));
    expect(h.onHide).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });
});

describe('AgentRail context menu rename', () => {
  it('Rename… calls onRename with the row id and the row as opener', () => {
    const onRename = jest.fn();
    render(
      <AgentRail
        agents={[BOLT, ATLAS]}
        selectedId="1"
        onSelect={jest.fn()}
        onMarkRead={jest.fn()}
        onRename={onRename}
      />,
    );
    fireEvent.contextMenu(row('@atlas'));
    fireEvent.click(item('Rename…'));
    expect(onRename).toHaveBeenCalledWith('2', row('@atlas'));
  });

  it('offers no Rename… for an archived agent', () => {
    render(
      <AgentRail
        agents={[BOLT]}
        archivedAgents={[ATLAS]}
        selectedId="1"
        onSelect={jest.fn()}
        onMarkRead={jest.fn()}
        onRename={jest.fn()}
      />,
    );
    fireEvent.contextMenu(row('@atlas'));
    expect(screen.queryByRole('menuitem', { name: 'Rename…' })).not.toBeInTheDocument();
  });
});

describe('AgentRail touch long-press', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('opens the menu and suppresses the click that selects the row', () => {
    const h = setup();
    fireEvent.pointerDown(row('@atlas'), TOUCH);
    act(() => {
      jest.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(screen.getByRole('menu')).toHaveStyle({ left: '3px', top: '4px' });
    fireEvent.pointerUp(row('@atlas'), TOUCH);
    fireEvent.click(row('@atlas'));
    expect(h.onSelect).not.toHaveBeenCalled();
  });
});
