import { fireEvent, render, screen } from '@testing-library/react';
import { installPointerEvent } from '../test/installPointerEvent';
import { AgentContextMenu } from './AgentContextMenu';

const X = 10;
const Y = 20;

function setup(canHide = true) {
  const handlers = {
    onOpenDetails: jest.fn(),
    onMarkRead: jest.fn(),
    onHide: jest.fn(),
    onClose: jest.fn(),
  };
  render(<AgentContextMenu x={X} y={Y} unread={false} canHide={canHide} {...handlers} />);
  return handlers;
}

const item = (name: string) => screen.getByRole('menuitem', { name });

beforeAll(installPointerEvent);

describe('AgentContextMenu', () => {
  it('renders a labelled menu at x/y with three items and focuses the first', () => {
    setup();
    const menu = screen.getByRole('menu', { name: 'Agent actions' });
    expect(menu).toHaveStyle({ position: 'fixed', left: `${X}px`, top: `${Y}px` });
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual([
      'Open details',
      'Mark read',
      'Hide from sidebar',
    ]);
    expect(item('Open details')).toHaveFocus();
  });

  it('wraps focus with ArrowDown and ArrowUp', () => {
    setup();
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(item('Hide from sidebar')).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(item('Open details')).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(item('Mark read')).toHaveFocus();
  });

  it('jumps with Home and End', () => {
    setup();
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'End' });
    expect(item('Hide from sidebar')).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(item('Open details')).toHaveFocus();
  });

  it('closes with the escape reason on Escape and on Tab, preventing default', () => {
    const h = setup();
    const menu = screen.getByRole('menu');
    expect(fireEvent.keyDown(menu, { key: 'Escape' })).toBe(false);
    expect(h.onClose).toHaveBeenLastCalledWith('escape');
    expect(fireEvent.keyDown(menu, { key: 'Tab' })).toBe(false);
    expect(h.onClose).toHaveBeenCalledTimes(2);
    expect(h.onClose).toHaveBeenLastCalledWith('escape');
  });

  it('closes with the outside reason on a pointerdown outside only', () => {
    const h = setup();
    fireEvent.pointerDown(screen.getByRole('menu'));
    expect(h.onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(document.body);
    expect(h.onClose).toHaveBeenCalledWith('outside');
  });

  it('runs the chosen action then closes with the action reason', () => {
    const h = setup();
    fireEvent.click(item('Mark read'));
    expect(h.onMarkRead).toHaveBeenCalledTimes(1);
    expect(h.onClose).toHaveBeenCalledWith('action');
    fireEvent.click(item('Open details'));
    fireEvent.click(item('Hide from sidebar'));
    expect(h.onOpenDetails).toHaveBeenCalledTimes(1);
    expect(h.onHide).toHaveBeenCalledTimes(1);
  });

  it('makes a disabled Hide aria-disabled and a no-op', () => {
    const h = setup(false);
    const hide = item('Hide from sidebar');
    expect(hide).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(hide);
    expect(h.onHide).not.toHaveBeenCalled();
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it('shows Edit profile only when a handler is given and runs it', () => {
    setup();
    expect(screen.queryByRole('menuitem', { name: 'Edit profile' })).not.toBeInTheDocument();
    document.body.innerHTML = '';
    const onEditProfile = jest.fn();
    const onClose = jest.fn();
    render(
      <AgentContextMenu
        x={X}
        y={Y}
        unread={false}
        canHide
        onOpenDetails={jest.fn()}
        onEditProfile={onEditProfile}
        onMarkRead={jest.fn()}
        onHide={jest.fn()}
        onClose={onClose}
      />,
    );
    fireEvent.click(item('Edit profile'));
    expect(onEditProfile).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('action');
  });

  it('shows Rename… only when a handler is given and the agent is not archived', () => {
    const onRename = jest.fn();
    const onClose = jest.fn();
    const base = { x: X, y: Y, unread: false, canHide: true, onOpenDetails: jest.fn() };
    const rest = { onMarkRead: jest.fn(), onHide: jest.fn(), onClose };
    const view = render(<AgentContextMenu {...base} {...rest} />);
    expect(screen.queryByRole('menuitem', { name: 'Rename…' })).not.toBeInTheDocument();
    view.rerender(<AgentContextMenu {...base} {...rest} onRename={onRename} archived />);
    expect(screen.queryByRole('menuitem', { name: 'Rename…' })).not.toBeInTheDocument();
    view.rerender(<AgentContextMenu {...base} {...rest} onRename={onRename} />);
    fireEvent.click(item('Rename…'));
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('action');
  });
});
