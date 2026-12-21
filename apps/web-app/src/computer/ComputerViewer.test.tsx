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

describe('ComputerViewer title', () => {
  const host = document.createElement('div');
  const viewer = (driving: boolean, handle?: string) => (
    <ComputerViewer
      host={host}
      onClose={jest.fn()}
      driving={driving}
      {...(handle ? { handle } : {})}
    />
  );

  it("shows the agent's handle as whose computer it is, when view only", () => {
    render(viewer(false, '@glenn-research'));
    expect(screen.getByText("@glenn-research's computer · view only")).toBeInTheDocument();
  });

  it("shows the agent's handle when the user is in control", () => {
    render(viewer(true, '@glenn-research'));
    expect(screen.getByText("@glenn-research's computer · You're in control")).toBeInTheDocument();
  });

  it('keeps the plain wording when no handle is known', () => {
    const { unmount } = render(viewer(false));
    expect(screen.getByText('Computer · view only')).toBeInTheDocument();
    unmount();
    render(viewer(true));
    expect(screen.getByText("Computer · You're in control")).toBeInTheDocument();
  });
});

describe('ComputerViewer empty-view hint', () => {
  const host = document.createElement('div');
  const viewer = (driving: boolean, handle?: string) => (
    <ComputerViewer
      host={host}
      onClose={jest.fn()}
      driving={driving}
      {...(handle ? { handle } : {})}
    />
  );

  it('names the agent below the frame when view only, and describes the frame', () => {
    render(viewer(false, '@glenn-research'));
    const line = screen.getByText('A black view means @glenn-research has no window open yet.');
    const frame = document.querySelector('.computer-frame');
    expect(frame?.nextElementSibling).toBe(line);
    expect(frame).toHaveAttribute('aria-describedby', line.id);
    expect(line).toHaveClass('settings-help', 'computer-black-hint');
    expect(
      screen.getByRole('img', {
        description: 'A black view means @glenn-research has no window open yet.',
      }),
    ).toBe(frame);
  });

  it('says the agent without a handle', () => {
    render(viewer(false));
    expect(
      screen.getByText('A black view means the agent has no window open yet.'),
    ).toBeInTheDocument();
  });

  it('is hidden while the user drives', () => {
    render(viewer(true, '@glenn-research'));
    expect(screen.queryByText(/A black view means/)).not.toBeInTheDocument();
    expect(document.querySelector('.computer-frame')).not.toHaveAttribute('aria-describedby');
  });
});
