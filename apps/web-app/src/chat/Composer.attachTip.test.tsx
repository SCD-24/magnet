import { act, createEvent, fireEvent, screen } from '@testing-library/react';
import { ATTACH_TIP, ATTACH_TIP_DELAY_MS } from './AttachTip';
import { LIMITS_TEXT } from './attachmentLimits';
import { createRegistry } from './commands/registry';
import type { ComposerCommands } from './commands/composerCommands';
import { renderTray, resetAttachmentMocks } from './composerAttachments-harness';

const attach = () => screen.getByRole('button', { name: 'Attach files' });
const tip = () => screen.queryByText(ATTACH_TIP);

function hover(): void {
  fireEvent.pointerEnter(attach());
}

function focusByKeyboard(): void {
  // jsdom does not track the input modality: stand in for :focus-visible.
  const button = attach();
  const matches = jest.spyOn(button, 'matches').mockImplementation((s) => s === ':focus-visible');
  fireEvent.focus(button);
  matches.mockRestore();
}

describe('the attach button tooltip', () => {
  beforeEach(() => {
    resetAttachmentMocks();
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  it('is not shown at first, and keeps the accessible name', () => {
    renderTray();
    expect(tip()).toBeNull();
    expect(attach()).toHaveAccessibleName('Attach files');
  });

  it('shows after the pointer rests on the button, and is hidden from screen readers', () => {
    renderTray();
    hover();
    act(() => void jest.advanceTimersByTime(ATTACH_TIP_DELAY_MS - 1));
    expect(tip()).toBeNull();
    act(() => void jest.advanceTimersByTime(1));
    expect(tip()?.parentElement).toHaveAttribute('aria-hidden', 'true');
    expect(attach()).toHaveAccessibleName('Attach files');
  });

  it('does not show if the pointer leaves first, or for a touch', () => {
    renderTray();
    hover();
    fireEvent.pointerLeave(attach());
    act(() => void jest.advanceTimersByTime(ATTACH_TIP_DELAY_MS * 2));
    expect(tip()).toBeNull();
    // jsdom has no PointerEvent, so the init dictionary would drop pointerType.
    const enter = createEvent.pointerEnter(attach());
    Object.defineProperty(enter, 'pointerType', { value: 'touch' });
    fireEvent(attach(), enter);
    act(() => void jest.advanceTimersByTime(ATTACH_TIP_DELAY_MS * 2));
    expect(tip()).toBeNull();
  });

  it('shows at once on keyboard focus, and hides on blur', () => {
    renderTray();
    focusByKeyboard();
    expect(tip()).not.toBeNull();
    fireEvent.blur(attach());
    expect(tip()).toBeNull();
  });

  it('does not show for a click focus (not focus-visible)', () => {
    renderTray();
    fireEvent.focus(attach());
    expect(tip()).toBeNull();
  });

  it('hides on Escape, and Escape reaches nothing else (not the draft, not other key listeners)', () => {
    renderTray();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'keep me' } });
    focusByKeyboard();
    const other = jest.fn();
    document.addEventListener('keydown', other);
    try {
      fireEvent.keyDown(attach(), { key: 'Escape' });
    } finally {
      document.removeEventListener('keydown', other);
    }
    expect(tip()).toBeNull();
    expect(other).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).toHaveValue('keep me');
  });

  it('hides on a click of the button, and stays hidden until the pointer re-enters', () => {
    renderTray();
    hover();
    act(() => void jest.advanceTimersByTime(ATTACH_TIP_DELAY_MS));
    expect(tip()).not.toBeNull();
    fireEvent.click(attach());
    expect(tip()).toBeNull();
    act(() => void jest.advanceTimersByTime(ATTACH_TIP_DELAY_MS * 2));
    expect(tip()).toBeNull();
    fireEvent.pointerLeave(attach());
    hover();
    act(() => void jest.advanceTimersByTime(ATTACH_TIP_DELAY_MS));
    expect(tip()).not.toBeNull();
  });

  it('does not show if the button is clicked before the pause ends', () => {
    renderTray();
    hover();
    fireEvent.click(attach());
    act(() => void jest.advanceTimersByTime(ATTACH_TIP_DELAY_MS * 2));
    expect(tip()).toBeNull();
  });

  it('leaves Escape to other handlers while the tooltip is not shown', () => {
    renderTray();
    const other = jest.fn();
    document.addEventListener('keydown', other);
    try {
      fireEvent.keyDown(attach(), { key: 'Escape' });
    } finally {
      document.removeEventListener('keydown', other);
    }
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('stays while the pointer is on the tooltip (it sits inside the hovered wrapper)', () => {
    renderTray();
    hover();
    act(() => void jest.advanceTimersByTime(ATTACH_TIP_DELAY_MS));
    const text = tip() as HTMLElement;
    expect(text.closest('.composer-attach-wrap')).toBe(attach().parentElement);
  });

  it('is not shown while files are refused', () => {
    const commands: ComposerCommands = {
      surface: 'chat',
      registry: createRegistry([]),
      execute: jest.fn(),
      leaving: 'fork',
    };
    renderTray({ commands });
    hover();
    act(() => void jest.advanceTimersByTime(ATTACH_TIP_DELAY_MS));
    focusByKeyboard();
    expect(tip()).toBeNull();
  });
});

describe('the limits line', () => {
  beforeEach(resetAttachmentMocks);

  it('starts by saying agents can read attached files, and still describes the button', () => {
    renderTray();
    expect(LIMITS_TEXT.startsWith('Agents can read attached files.')).toBe(true);
    expect(attach()).toHaveAccessibleDescription(
      expect.stringContaining('Agents can read attached files.'),
    );
  });
});
