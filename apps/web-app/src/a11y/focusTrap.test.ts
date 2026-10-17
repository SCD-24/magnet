import { trapTab } from './focusTrap';

function tab(panel: HTMLElement, shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, cancelable: true });
  trapTab(event, panel);
  return event;
}

describe('trapTab', () => {
  let panel: HTMLDivElement;

  beforeEach(() => {
    panel = document.createElement('div');
    panel.innerHTML =
      '<button id="a">a</button><button id="b">b</button>' +
      '<button id="c" style="display: none">c</button>';
    document.body.append(panel);
  });

  afterEach(() => panel.remove());

  it('wraps from the last rendered control, ignoring display:none ones', () => {
    const b = panel.querySelector<HTMLElement>('#b');
    b?.focus();
    expect(tab(panel).defaultPrevented).toBe(true);
    expect(panel.querySelector('#a')).toHaveFocus();
  });

  it('wraps backwards from the first control to the last rendered one', () => {
    panel.querySelector<HTMLElement>('#a')?.focus();
    expect(tab(panel, true).defaultPrevented).toBe(true);
    expect(panel.querySelector('#b')).toHaveFocus();
  });
});
