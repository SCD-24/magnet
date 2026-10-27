import { fireEvent, render, screen } from '@testing-library/react';
import { ConfirmRemove } from '../settings/ConfirmRemove';
import { SettingsModal } from './SettingsModal';

function setup() {
  const onClose = jest.fn();
  const utils = render(
    <SettingsModal onClose={onClose}>
      <button type="button">Inner</button>
    </SettingsModal>,
  );
  return { onClose, ...utils };
}

describe('SettingsModal', () => {
  it('focuses the close button and closes on Escape', () => {
    const { onClose } = setup();
    const close = screen.getByRole('button', { name: 'Close settings' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('renders a header with the title as the dialog name and the close button', () => {
    render(
      <SettingsModal onClose={jest.fn()} title="Settings">
        <button type="button">Inner</button>
      </SettingsModal>,
    );
    const heading = screen.getByRole('heading', { name: 'Settings', level: 2 });
    expect(screen.getByRole('dialog', { name: 'Settings' })).toHaveAttribute(
      'aria-labelledby',
      heading.id,
    );
    expect(heading.parentElement).toContainElement(
      screen.getByRole('button', { name: 'Close settings' }),
    );
    expect(screen.getByRole('button', { name: 'Close settings' })).toHaveFocus();
  });

  it('renders no title when none is given and keeps an explicit label', () => {
    setup();
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Settings' })).toHaveAttribute(
      'aria-label',
      'Settings',
    );
  });

  it('closes on scrim click but not on panel click', () => {
    const { onClose } = setup();
    fireEvent.click(screen.getByRole('dialog'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('dialog').parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('traps Tab and Shift+Tab', () => {
    setup();
    const close = screen.getByRole('button', { name: 'Close settings' });
    const inner = screen.getByRole('button', { name: 'Inner' });
    inner.focus();
    fireEvent.keyDown(inner, { key: 'Tab' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(inner).toHaveFocus();
  });

  it('pulls focus back in when it has escaped the panel', () => {
    setup();
    const close = screen.getByRole('button', { name: 'Close settings' });
    const inner = screen.getByRole('button', { name: 'Inner' });
    close.blur();
    fireEvent.keyDown(document.body, { key: 'Tab' });
    expect(close).toHaveFocus();
    close.blur();
    fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true });
    expect(inner).toHaveFocus();
  });

  it('ignores controls inside a hidden panel when wrapping', () => {
    render(
      <SettingsModal onClose={jest.fn()}>
        <button type="button">Visible</button>
        <div hidden>
          <button type="button">Concealed</button>
        </div>
      </SettingsModal>,
    );
    const visible = screen.getByRole('button', { name: 'Visible' });
    visible.focus();
    fireEvent.keyDown(visible, { key: 'Tab' });
    expect(screen.getByRole('button', { name: 'Close settings' })).toHaveFocus();
  });

  describe('with a ConfirmRemove inside', () => {
    function setupConfirm(onOpen?: () => void) {
      const onClose = jest.fn();
      render(
        <SettingsModal onClose={onClose}>
          <ConfirmRemove
            action="Remove"
            subject="Brave"
            question="Remove Brave?"
            groupLabel="Confirm removing Brave"
            onConfirm={jest.fn()}
            onOpen={onOpen}
          />
        </SettingsModal>,
      );
      const trigger = screen.getByRole('button', { name: 'Remove Brave' });
      fireEvent.click(trigger);
      return { onClose };
    }

    it('Escape in the question cancels it, keeps Settings open and refocuses the trigger', () => {
      const { onClose } = setupConfirm();
      fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Escape' });
      expect(screen.queryByRole('group')).toBeNull();
      expect(screen.getByRole('button', { name: 'Remove Brave' })).toHaveFocus();
      expect(onClose).not.toHaveBeenCalled();
    });

    it('calls onOpen when the question opens', () => {
      const onOpen = jest.fn();
      setupConfirm(onOpen);
      expect(onOpen).toHaveBeenCalledTimes(1);
    });

    it('a second Escape closes Settings', () => {
      const { onClose } = setupConfirm();
      fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Escape' });
      fireEvent.keyDown(screen.getByRole('button', { name: 'Remove Brave' }), { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('Escape with no question open closes Settings', () => {
      const { onClose } = setupConfirm();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.keyDown(screen.getByRole('button', { name: 'Remove Brave' }), { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('restores focus on unmount', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const { unmount } = setup();
    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });
});
