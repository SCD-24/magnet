import { act, fireEvent, render, screen } from '@testing-library/react';
import { AwayNotices } from './AwayNotices';
import { getAway, publishAway, resetAway, type AwayOutcome } from './awayNotice';

const link = { agentId: 'A1', threadId: 'T2', messageId: '' };
const outcome = (over: Partial<AwayOutcome> = {}): AwayOutcome => ({
  ...{ kind: 'fork', failed: false, title: 'Plan B', source: 'Plan', link },
  ...over,
});

function show(onOpen = jest.fn()) {
  render(<AwayNotices onOpen={onOpen} />);
  return onOpen;
}

afterEach(() => {
  act(() => resetAway());
});

describe('AwayNotices', () => {
  it('renders only the empty live region while there is nothing to say', () => {
    show();
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('says in the live region, once, that the new chat is ready, and shows the bar', () => {
    show();
    act(() => publishAway(outcome()));
    expect(screen.getByRole('status')).toHaveTextContent(
      'New chat \u201CPlan B\u201D is ready, forked from \u201CPlan\u201D.',
    );
    const bar = screen.getByRole('group', { name: 'Notice' });
    expect(bar).toHaveTextContent('\u201CPlan B\u201D is ready.Forked from \u201CPlan\u201D.');
    expect(bar).not.toHaveAttribute('aria-live');
  });

  it('Open chat opens the chat and removes the notice', () => {
    const onOpen = show();
    act(() => publishAway(outcome()));
    fireEvent.click(screen.getByRole('button', { name: 'Open chat' }));
    expect(onOpen).toHaveBeenCalledWith(link);
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('shows a failure with a mark beyond colour and opens the source chat', () => {
    const onOpen = show();
    const source = { ...link, threadId: 'T1' };
    act(() => publishAway(outcome({ failed: true, title: 'Plan', link: source })));
    const bar = screen.getByRole('group', { name: 'Notice' });
    expect(bar).toHaveTextContent('Couldn\u2019t fork \u201CPlan\u201D.');
    expect(bar).toHaveTextContent('Nothing was changed. Open the chat to try again.');
    fireEvent.click(screen.getByRole('button', { name: 'Open chat' }));
    expect(onOpen).toHaveBeenCalledWith(source);
  });

  it('dismisses with the button and with Esc inside the notice, and takes no focus on its own', () => {
    show();
    act(() => publishAway(outcome()));
    expect(document.body).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }));
    expect(getAway().notices).toHaveLength(0);
    act(() => publishAway(outcome()));
    fireEvent.keyDown(screen.getByRole('button', { name: 'Open chat' }), { key: 'Escape' });
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('moves focus to the next notice after a dismissal, else to the open chat, not the app', () => {
    const app = document.createElement('main');
    app.className = 'app';
    const thread = document.createElement('div');
    thread.className = 'thread';
    thread.setAttribute('role', 'region');
    thread.tabIndex = 0;
    app.append(thread);
    document.body.append(app);
    show();
    act(() => {
      publishAway(outcome({ title: 'One', link: { ...link, threadId: 'T2' } }));
      publishAway(outcome({ title: 'Two', link: { ...link, threadId: 'T3' } }));
    });
    const dismiss = screen.getAllByRole('button', { name: 'Dismiss notice' });
    fireEvent.click(dismiss[0] as HTMLElement);
    expect(screen.getByRole('button', { name: 'Open chat' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }));
    expect(thread).toHaveFocus();
    expect(app).not.toHaveFocus();
    expect(thread).toHaveAttribute('data-away-focus');
    thread.blur();
    expect(thread).not.toHaveAttribute('data-away-focus');
    app.remove();
  });

  it('focuses the heading of a visible full-page view, not the hidden chat', () => {
    const page = document.createElement('div');
    const heading = document.createElement('h1');
    heading.tabIndex = -1;
    const hidden = document.createElement('div');
    hidden.hidden = true;
    const stale = document.createElement('h1');
    stale.tabIndex = -1;
    hidden.append(stale);
    page.append(hidden, heading);
    document.body.append(page);
    show();
    act(() => publishAway(outcome()));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }));
    expect(heading).toHaveFocus();
    page.remove();
  });

  it('does not let Esc reach the agent panel, which also closes on Esc', () => {
    show();
    act(() => publishAway(outcome()));
    const seen = jest.fn();
    document.addEventListener('keydown', seen);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Open chat' }), { key: 'Escape' });
    document.removeEventListener('keydown', seen);
    expect(seen.mock.calls[0][0].defaultPrevented).toBe(true);
  });

  it('speaks a second notice with the same words again after the first was dismissed', () => {
    show();
    act(() => publishAway(outcome()));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    act(() => publishAway(outcome()));
    expect(screen.getByRole('status')).not.toBeEmptyDOMElement();
  });

  it('speaks the same sentence again while the first notice is still shown', () => {
    show();
    act(() => publishAway(outcome()));
    const first = screen.getByRole('status').firstElementChild;
    act(() => publishAway(outcome()));
    const second = screen.getByRole('status').firstElementChild;
    expect(screen.getAllByRole('group')).toHaveLength(2);
    expect(second).not.toBe(first);
    expect(second).toHaveTextContent(first?.textContent ?? 'missing');
  });

  it('says the original is still active when a rewind could not archive it', () => {
    show();
    act(() => publishAway(outcome({ partial: true })));
    expect(screen.getByRole('group', { name: 'Notice' })).toHaveTextContent(
      'Forked from \u201CPlan\u201D. The original is still active.',
    );
    expect(screen.getByRole('status')).toHaveTextContent('The original is still active.');
  });
});
