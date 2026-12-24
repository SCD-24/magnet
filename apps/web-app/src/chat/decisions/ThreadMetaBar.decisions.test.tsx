import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Agent, Api } from '../../api';
import { ThreadMetaBar } from '../ThreadMetaBar';
import { DecisionsPanel } from './DecisionsPanel';
import {
  CAP_TEXT,
  EMPTY_TEXT,
  GONE_AUTHOR_TEXT,
  HELP_TEXT,
  LOADING_TEXT,
  LOAD_FAILED_TEXT,
  PILL_NOTE,
  USER_AUTHOR_TEXT,
  WEB_PILL_TEXT,
} from './decisionsText';

const AT = '2026-12-01T10:00:00.000Z';
const DEV: Agent = { id: 'A1', handle: 'dev', status: 'active' };

type Row = Record<string, unknown>;
const row = (more: Row = {}): Row => ({
  ...{ id: 'D1', text: 'We use Postgres', source: 'agent', agentId: 'A1', createdAt: AT },
  ...{ tainted: false },
  ...more,
});

function setup(first: () => Promise<unknown>) {
  const getThreadDecisions = jest.fn(first);
  const api = { threads: { getThreadDecisions } } as unknown as Api;
  const view = render(<ThreadMetaBar api={api} agents={[DEV]} scope="chat" threadId="T1" />);
  return { getThreadDecisions, view, api };
}

const loaded = (...rows: Row[]) => Promise.resolve({ decisions: rows });
const chip = () => screen.getByRole('button', { name: /^Decisions/ });

async function open() {
  await screen.findByRole('button', { name: /^Decisions/ });
  fireEvent.click(chip());
}

describe('decisions chip and panel', () => {
  it('shows nothing for a thread with no records', async () => {
    const { getThreadDecisions, view } = setup(() => loaded());
    await waitFor(() => expect(getThreadDecisions).toHaveBeenCalledWith('T1'));
    await act(async () => undefined);
    expect(view.container).toBeEmptyDOMElement();
  });

  it('shows the chip with a count and opens the list under it', async () => {
    setup(() => loaded(row(), row({ id: 'D2', text: 'Second' })));
    const button = await screen.findByRole('button', { name: 'Decisions 2' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('region', { name: 'Decisions' })).toBeNull();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveAttribute('aria-controls', 'decisions-panel');
    const panel = screen.getByRole('region', { name: 'Decisions' });
    expect(panel).toHaveAttribute('id', 'decisions-panel');
    expect(within(panel).getByText('Decisions in this chat')).toBeInTheDocument();
    expect(within(panel).getAllByRole('listitem')).toHaveLength(2);
  });

  it('lists the newest record first and says who recorded it', async () => {
    setup(() =>
      loaded(
        row({ text: 'older', createdAt: '2026-12-01T09:00:00.000Z' }),
        row({ id: 'D2', text: 'newer', source: 'user', agentId: null }),
        row({ id: 'D3', text: 'gone', agentId: 'A9' }),
      ),
    );
    await open();
    const items = screen.getAllByRole('listitem');
    expect(items.map((li) => within(li).getByText(/^(older|newer|gone)$/).textContent)).toEqual([
      'gone',
      'newer',
      'older',
    ]);
    expect(within(items[0]!).getByText(GONE_AUTHOR_TEXT)).toBeInTheDocument();
    expect(within(items[1]!).getByText(USER_AUTHOR_TEXT)).toBeInTheDocument();
    expect(within(items[2]!).getByText('Recorded by @dev')).toBeInTheDocument();
    expect(items[2]!.querySelector('time')).toHaveAttribute('datetime', '2026-12-01T09:00:00.000Z');
  });

  it('shows the web label only for a tainted record, before its text', async () => {
    setup(() =>
      loaded(
        row({ id: 'D1', text: 'clean one' }),
        row({ id: 'D2', text: 'web one', tainted: true }),
      ),
    );
    await open();
    const [web, clean] = screen.getAllByRole('listitem');
    expect(within(web!).getByText(WEB_PILL_TEXT)).toBeInTheDocument();
    expect(web!.textContent?.indexOf(WEB_PILL_TEXT)).toBeLessThan(
      web!.textContent?.indexOf('web one') ?? -1,
    );
    expect(within(clean!).queryByText(WEB_PILL_TEXT)).toBeNull();
    expect(screen.getByText(PILL_NOTE)).toBeInTheDocument();
  });

  it('shows no footnote when nothing is tainted', async () => {
    setup(() => loaded(row()));
    await open();
    expect(screen.queryByText(PILL_NOTE)).toBeNull();
    expect(screen.queryByText(WEB_PILL_TEXT)).toBeNull();
  });

  it('treats a flag that is not exactly false as tainted', async () => {
    setup(() => loaded(row({ tainted: undefined })));
    await open();
    expect(screen.getByText(WEB_PILL_TEXT)).toBeInTheDocument();
  });

  it('renders record text as plain text: no links, no markup, no images', async () => {
    const text =
      '<a href="https://evil.example/x">click</a> <b>bold</b> ![i](https://e.example/i.png) https://e.example';
    setup(() => loaded(row({ text, tainted: true })));
    await open();
    const panel = screen.getByRole('region', { name: 'Decisions' });
    expect(within(panel).getByText(text)).toBeInTheDocument();
    expect(panel.querySelector('a, b, img, script')).toBeNull();
  });

  it('clamps a long record behind Show more and leaves a short one alone', async () => {
    setup(() =>
      loaded(row({ id: 'D1', text: 'x'.repeat(281) }), row({ id: 'D2', text: 'y'.repeat(280) })),
    );
    await open();
    const buttons = screen.getAllByRole('button', { name: /^Show (more|less)$/ });
    expect(buttons).toHaveLength(1);
    const long = screen.getByText('x'.repeat(281));
    expect(long).toHaveClass('decision-text-clamped');
    expect(buttons[0]).toHaveAccessibleDescription('x'.repeat(281));
    fireEvent.click(buttons[0]!);
    expect(long).not.toHaveClass('decision-text-clamped');
    expect(buttons[0]).toHaveTextContent('Show less');
    expect(buttons[0]).toHaveAttribute('aria-expanded', 'true');
  });

  it('has no delete, edit or add control', async () => {
    setup(() => loaded(row({ tainted: true })));
    await open();
    const names = screen.getAllByRole('button').map((b) => b.textContent);
    expect(names.join(' ')).not.toMatch(/delete|remove|edit|add|new/i);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('says the list is full at 50 records', async () => {
    const many = Array.from({ length: 50 }, (_, i) => row({ id: `D${String(i)}` }));
    setup(() => loaded(...many));
    await screen.findByRole('button', { name: 'Decisions 50' });
    fireEvent.click(chip());
    expect(screen.getByText(CAP_TEXT)).toBeInTheDocument();
  });

  it('says so, in a room, with the room title', async () => {
    const api = { threads: { getThreadDecisions: () => loaded(row()) } } as unknown as Api;
    render(<ThreadMetaBar api={api} agents={[DEV]} scope="room" threadId="R1" />);
    fireEvent.click(await screen.findByRole('button', { name: /^Decisions/ }));
    expect(screen.getByText('Decisions in this room')).toBeInTheDocument();
  });

  it('closes on Escape and puts focus back on the chip', async () => {
    setup(() => loaded(row({ text: 'x'.repeat(300) })));
    await open();
    const more = screen.getByRole('button', { name: 'Show more' });
    more.focus();
    fireEvent.keyDown(more, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Decisions' })).toBeNull();
    expect(chip()).toHaveFocus();
    expect(chip()).toHaveAttribute('aria-expanded', 'false');
  });

  it('refetches each time the panel opens', async () => {
    const { getThreadDecisions } = setup(() => loaded(row()));
    await open();
    fireEvent.click(chip());
    fireEvent.click(chip());
    await waitFor(() => expect(getThreadDecisions).toHaveBeenCalledTimes(3));
  });
});

describe('decisions states', () => {
  it('shows no chip when the first load fails and no list was held before', async () => {
    const { getThreadDecisions, view } = setup(() => Promise.reject(new Error('boom')));
    await waitFor(() => expect(getThreadDecisions).toHaveBeenCalledWith('T1'));
    await act(async () => undefined);
    expect(view.container).toBeEmptyDOMElement();
  });

  it('keeps the chip when a refetch fails after a list was held', async () => {
    const { getThreadDecisions } = setup(() => loaded(row()));
    await open();
    getThreadDecisions.mockImplementation(() => Promise.reject(new Error('down')));
    fireEvent.click(chip());
    fireEvent.click(chip());
    await screen.findByRole('status');
    expect(chip()).toBeInTheDocument();
  });

  it('shows an alert with Try again when the panel has no list and the load failed', () => {
    const onRetry = jest.fn();
    render(
      <DecisionsPanel
        state={{ decisions: null, failed: true, fetchedAt: null }}
        agents={[DEV]}
        scope="chat"
        retrying={false}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(LOAD_FAILED_TEXT);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows the empty text when the panel is open and the last record has gone', async () => {
    const { getThreadDecisions } = setup(() => loaded(row()));
    await open();
    getThreadDecisions.mockImplementation(() => loaded());
    fireEvent.click(chip());
    fireEvent.click(chip());
    expect(await screen.findByText(EMPTY_TEXT)).toBeInTheDocument();
    expect(chip()).toBeInTheDocument();
  });

  it('keeps the list and says it could not refresh when a refetch fails', async () => {
    const { getThreadDecisions } = setup(() => loaded(row({ text: 'kept' })));
    await open();
    fireEvent.click(chip());
    getThreadDecisions.mockImplementation(() => Promise.reject(new Error('down')));
    fireEvent.click(chip());
    expect(await screen.findByRole('status')).toHaveTextContent(
      /^Could not refresh\. Showing the list from /,
    );
    expect(screen.getByText('kept')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a loading status while the first load is pending and the panel is open', async () => {
    let finish: (v: unknown) => void = () => undefined;
    setup(() => new Promise((r) => (finish = r)));
    expect(screen.queryByRole('button')).toBeNull();
    expect(LOADING_TEXT).toBe('Loading decisions…');
    await act(async () => finish({ decisions: [row()] }));
    expect(await screen.findByRole('button', { name: 'Decisions 1' })).toBeInTheDocument();
  });

  it('drops the list of the previous thread when the thread changes', async () => {
    const getThreadDecisions = jest.fn((id: string) =>
      id === 'T1' ? loaded(row({ text: 'first thread' })) : loaded(),
    );
    const api = { threads: { getThreadDecisions } } as unknown as Api;
    const { rerender } = render(
      <ThreadMetaBar api={api} agents={[DEV]} scope="chat" threadId="T1" />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /^Decisions/ }));
    expect(screen.getByText('first thread')).toBeInTheDocument();
    rerender(<ThreadMetaBar api={api} agents={[DEV]} scope="chat" threadId="T2" />);
    await waitFor(() => expect(getThreadDecisions).toHaveBeenCalledWith('T2'));
    expect(screen.queryByText('first thread')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Decisions/ })).toBeNull();
  });

  it('keeps the goal chip, with the decisions chip beside it in one bar', async () => {
    const api = { threads: { getThreadDecisions: () => loaded(row()) } } as unknown as Api;
    const { container } = render(
      <ThreadMetaBar api={api} agents={[DEV]} scope="chat" threadId="T1" goal="Ship it" />,
    );
    await screen.findByRole('button', { name: /^Decisions/ });
    const bar = container.querySelector('.thread-meta-bar');
    expect(bar).toContainElement(screen.getByText('Ship it'));
    expect(bar).toContainElement(chip());
  });

  it('shows the goal alone when there are no records, and nothing when there is neither', async () => {
    const api = { threads: { getThreadDecisions: () => loaded() } } as unknown as Api;
    render(<ThreadMetaBar api={api} agents={[DEV]} scope="chat" threadId="T1" goal="Ship it" />);
    await act(async () => undefined);
    expect(screen.getByText('Ship it')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows nothing when the api has no threads client', () => {
    const { container } = render(
      <ThreadMetaBar api={{} as Api} agents={[]} scope="chat" threadId="T1" />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('decisions review fixes', () => {
  it('shows a busy loading status instead of the alert while Try again runs', () => {
    render(
      <DecisionsPanel
        state={{ decisions: null, failed: true, fetchedAt: null }}
        agents={[DEV]}
        scope="chat"
        retrying
        onRetry={jest.fn()}
      />,
    );
    expect(screen.getByRole('region', { name: 'Decisions' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveTextContent(LOADING_TEXT);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('refetches when an agent turn finishes, so the first record shows the chip', async () => {
    let rows: Row[] = [];
    const getThreadDecisions = jest.fn(() => loaded(...rows));
    const api = { threads: { getThreadDecisions } } as unknown as Api;
    const props = { api, agents: [DEV], scope: 'chat' as const, threadId: 'T1' };
    const { rerender } = render(<ThreadMetaBar {...props} working />);
    await act(async () => undefined);
    expect(screen.queryByRole('button')).toBeNull();
    rows = [row()];
    rerender(<ThreadMetaBar {...props} working />);
    expect(getThreadDecisions).toHaveBeenCalledTimes(1);
    rerender(<ThreadMetaBar {...props} working={false} />);
    expect(await screen.findByRole('button', { name: 'Decisions 1' })).toBeInTheDocument();
    expect(getThreadDecisions).toHaveBeenCalledTimes(2);
  });

  it('puts the pill explanation directly under the help line', async () => {
    setup(() => loaded(row({ tainted: true })));
    await open();
    const note = screen.getByText(PILL_NOTE);
    expect(note.previousElementSibling).toHaveTextContent(HELP_TEXT);
    expect(note.nextElementSibling).toHaveClass('decision-list');
  });

  it('gives the time a readable full date in its title', async () => {
    setup(() => loaded(row()));
    await open();
    const title = document.querySelector('time')?.getAttribute('title') ?? '';
    expect(title).not.toBe(AT);
    expect(title).toMatch(/2026/);
    expect(title).toMatch(/December|2026/);
  });

  it('says it could not refresh when the held list is empty', async () => {
    const { getThreadDecisions } = setup(() => loaded(row()));
    await open();
    getThreadDecisions.mockImplementation(() => loaded());
    fireEvent.click(chip());
    fireEvent.click(chip());
    await screen.findByText(EMPTY_TEXT);
    getThreadDecisions.mockImplementation(() => Promise.reject(new Error('down')));
    fireEvent.click(chip());
    fireEvent.click(chip());
    expect(await screen.findByRole('status')).toHaveTextContent(/^Could not refresh/);
    expect(screen.getByText(EMPTY_TEXT)).toBeInTheDocument();
  });

  it('keeps the chip and its focus when Escape closes an empty panel', async () => {
    const { getThreadDecisions } = setup(() => loaded(row()));
    await open();
    getThreadDecisions.mockImplementation(() => loaded());
    fireEvent.click(chip());
    fireEvent.click(chip());
    const empty = await screen.findByText(EMPTY_TEXT);
    fireEvent.keyDown(empty, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Decisions' })).toBeNull();
    expect(chip()).toHaveFocus();
  });
});
