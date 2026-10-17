import { fireEvent, render, screen } from '@testing-library/react';
import { RailDrawer } from './RailDrawer';

function renderDrawer(onClose = jest.fn()) {
  render(
    <RailDrawer label="Agents" onClose={onClose}>
      <button type="button">first</button>
      <button type="button" data-agent-id="A2" aria-current="true">
        second
      </button>
      <button type="button">last</button>
    </RailDrawer>,
  );
  return onClose;
}

describe('RailDrawer', () => {
  it('is a named modal dialog', () => {
    renderDrawer();
    const dialog = screen.getByRole('dialog', { name: 'Agents' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('id', 'rail-drawer');
  });

  it('focuses the selected agent on mount', () => {
    renderDrawer();
    expect(screen.getByRole('button', { name: 'second' })).toHaveFocus();
  });

  it('closes on Escape', () => {
    const onClose = renderDrawer();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores an Escape another handler already took', () => {
    const onClose = renderDrawer();
    const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    event.preventDefault();
    document.dispatchEvent(event);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('ignores Escape while a menu is open', () => {
    const onClose = renderDrawer();
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    document.body.appendChild(menu);
    fireEvent.keyDown(document, { key: 'Escape' });
    menu.remove();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on a scrim press', () => {
    const onClose = renderDrawer();
    const scrim = document.querySelector('.rail-drawer-scrim') as HTMLElement;
    fireEvent.click(scrim);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps Tab inside the drawer', () => {
    renderDrawer();
    const last = screen.getByRole('button', { name: 'last' });
    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
  });
});
