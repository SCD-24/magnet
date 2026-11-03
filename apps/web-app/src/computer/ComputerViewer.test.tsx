import { render, screen } from '@testing-library/react';
import { ComputerViewer } from './ComputerViewer';

function handBackButton(): HTMLButtonElement {
  const button = document.createElement('button');
  button.dataset['controlAction'] = 'hand-back';
  document.body.appendChild(button);
  return button;
}

describe('ComputerViewer focus on close', () => {
  const host = document.createElement('div');
  const viewer = (driving: boolean) => (
    <ComputerViewer host={host} onClose={jest.fn()} driving={driving} />
  );

  afterEach(() => document.body.replaceChildren());

  it('returns to the opener that is still on the page', () => {
    const expand = document.createElement('button');
    document.body.appendChild(expand);
    expand.focus();
    const { unmount } = render(viewer(false));
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    unmount();
    expect(expand).toHaveFocus();
  });

  it('focuses Hand back when the opener is gone and the user drives', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const { unmount } = render(viewer(true));
    opener.remove();
    const handBack = handBackButton();
    unmount();
    expect(handBack).toHaveFocus();
  });

  it('focuses Hand back when nothing had focus at open and the user drives', () => {
    const { unmount } = render(viewer(true));
    const handBack = handBackButton();
    unmount();
    expect(handBack).toHaveFocus();
  });
});
