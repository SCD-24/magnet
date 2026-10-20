import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import { QuickSwitcher, type QuickSwitcherProps } from './QuickSwitcher';

const agent = (id: string, handle: string, title: string) => ({
  id,
  handle,
  title,
  status: 'idle',
  model_id: 'claude-sonnet',
});
const room = (id: string, title: string, archived = false) =>
  ({ id, title, lead_agent_id: null, archived_at: archived ? 'x' : null, created_at: 'x' }) as Room;

function setup(overrides: Partial<QuickSwitcherProps> = {}) {
  const props: QuickSwitcherProps = {
    agents: [
      agent('A1', 'ada', 'Planner'),
      agent('A2', 'sam', 'Builder'),
      agent('A3', 'hid', 'Ghost'),
    ],
    rooms: [room('R1', 'Launch room'), room('R2', 'Old room', true)],
    unreadIds: new Set(['A2']),
    hiddenIds: new Set(['A3']),
    working: {},
    currentId: 'A1',
    recents: [],
    onChooseAgent: jest.fn(),
    onChooseRoom: jest.fn(),
    onUnhide: jest.fn(),
    onNewAgent: jest.fn(),
    onPushRecent: jest.fn(),
    onClose: jest.fn(),
    ...overrides,
  };
  render(<QuickSwitcher {...props} />);
  return props;
}

const input = () => screen.getByRole('combobox');
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const press = (key: string) => fireEvent.keyDown(input(), { key });
const activeName = () => {
  const id = input().getAttribute('aria-activedescendant') as string;
  const node = document.getElementById(id);
  return node?.getAttribute('aria-label') ?? node?.querySelector('.qs-name')?.textContent;
};

describe('QuickSwitcher', () => {
  it('is a named modal dialog with a combobox that keeps focus', () => {
    setup();
    const dialog = screen.getByRole('dialog', { name: 'Jump to' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('data-quick-switcher');
    expect(input()).toHaveFocus();
    expect(input()).toHaveAttribute('aria-autocomplete', 'list');
    expect(input()).toHaveAttribute('aria-controls', screen.getByRole('listbox').id);
    press('ArrowDown');
    expect(input()).toHaveFocus();
  });

  it('labels the sections and puts status in option names', () => {
    setup({ working: { A1: { label: 'Working for @sam', threadId: 't', messageId: 'm' } } });
    expect(screen.getByRole('group', { name: 'AGENTS' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'ROOMS' })).toBeInTheDocument();
    expect(
      screen.getByRole('option', { name: /^@ada.*Current.*Working for @sam$/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /^@sam.*unread$/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /^Old room.*archived$/ })).toBeInTheDocument();
  });

  it('tags hidden agents with Hidden', () => {
    setup();
    type('hid');
    expect(screen.getByRole('option', { name: /Ghost.*Hidden/ })).toBeInTheDocument();
  });

  it('highlights matches with <mark>', () => {
    setup();
    type('bui');
    const marks = Array.from(document.querySelectorAll('mark')).map((m) => m.textContent);
    expect(marks).toEqual(['Bui']);
  });

  it('wraps with arrows and jumps with Home/End; the New agent row is last', () => {
    setup();
    const first = activeName();
    press('ArrowUp');
    expect(activeName()).toBe('New agent');
    press('ArrowDown');
    expect(activeName()).toBe(first);
    press('End');
    expect(activeName()).toBe('New agent');
    press('Home');
    expect(activeName()).toBe(first);
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true');
  });

  it('Enter chooses an agent and refocuses the composer', () => {
    const props = setup();
    press('Enter');
    expect(props.onPushRecent).toHaveBeenCalledWith('A2');
    expect(props.onChooseAgent).toHaveBeenCalledWith('A2');
    expect(props.onClose).toHaveBeenCalledWith({ focusComposer: true });
  });

  it('chooses a room by click', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('option', { name: 'Launch room' }));
    expect(props.onPushRecent).toHaveBeenCalledWith('R1');
    expect(props.onChooseRoom).toHaveBeenCalledWith('R1');
    expect(props.onClose).toHaveBeenCalledWith({ focusComposer: true });
  });

  it('unhides a hidden agent before choosing it', () => {
    const props = setup();
    type('hid');
    press('Enter');
    const unhide = (props.onUnhide as jest.Mock).mock.invocationCallOrder[0] as number;
    const choose = (props.onChooseAgent as jest.Mock).mock.invocationCallOrder[0] as number;
    expect(props.onUnhide).toHaveBeenCalledWith('A3');
    expect(unhide).toBeLessThan(choose);
  });

  it('hover moves the active option', () => {
    setup();
    fireEvent.mouseEnter(screen.getByRole('option', { name: 'Launch room' }));
    expect(activeName()).toBe('Launch room');
  });

  it('Escape clears a query first, then closes', () => {
    const props = setup();
    type('ada');
    press('Escape');
    expect(input()).toHaveValue('');
    expect(props.onClose).not.toHaveBeenCalled();
    press('Escape');
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('shows No results and a Create agent row that prefills', () => {
    const props = setup();
    type('zzz');
    expect(screen.getByText('No results for “zzz”')).toBeInTheDocument();
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(1);
    press('Enter');
    expect(props.onClose).toHaveBeenCalledWith();
    expect(props.onNewAgent).toHaveBeenCalledWith('zzz');
  });

  it('New agent row without a query has no prefill', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('option', { name: 'New agent' }));
    expect(props.onNewAgent).toHaveBeenCalledWith();
  });

  it('announces the count after a debounce', () => {
    jest.useFakeTimers();
    try {
      setup();
      const live = screen.getByRole('status');
      expect(live).toHaveTextContent('');
      act(() => {
        jest.advanceTimersByTime(260);
      });
      expect(live).toHaveTextContent('4 results');
      type('zzz');
      act(() => {
        jest.advanceTimersByTime(260);
      });
      expect(live).toHaveTextContent('No results');
    } finally {
      jest.useRealTimers();
    }
  });

  it('closes on a scrim click', () => {
    const props = setup();
    fireEvent.click(document.querySelector('.qs-scrim') as HTMLElement);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('shows a Back button instead of the footer on mobile', () => {
    const props = setup({ mobile: true });
    expect(document.querySelector('.qs-footer')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('shows the footer hint on desktop', () => {
    setup();
    expect(screen.getByText('esc to close')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
  });
});
