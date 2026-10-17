/** Selector for the controls that can take keyboard focus inside a trap. */
export const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Keeps Tab and Shift+Tab inside a container, wrapping at both ends.
 * Focus that has escaped the container is pulled back in.
 * @param event - the Tab keydown event.
 * @param panel - the container to trap focus in.
 */
export function trapTab(event: globalThis.KeyboardEvent, panel: HTMLElement | null): void {
  const items = Array.from(panel?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []).filter(
    (item) =>
      !item.hasAttribute('disabled') &&
      !item.closest('[hidden]') &&
      window.getComputedStyle(item).display !== 'none',
  );
  const first = items[0];
  const last = items[items.length - 1];
  if (!first || !last) return;
  const active = document.activeElement;
  if (!panel?.contains(active)) {
    // Focus escaped (e.g. the focused control was removed): pull it back in.
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}
