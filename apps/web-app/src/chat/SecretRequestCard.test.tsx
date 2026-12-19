import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import { ApiError, type Agent, type Api } from '../api';
import { initialChatState, type ChatState } from './chatTypes';
import type { StreamHandlers } from '../stream';
import { Conversation } from './Conversation';
import { RoomPane } from './RoomPane';
import { SECRET_POLL_MS } from './secretRequests';
import { SecretRequests } from './SecretRequestCard';

const FAKE_VALUE = 'fake-secret-value-do-not-use';
const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const ROW: SecretSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'github-token',
  host: 'api.github.com',
  scheme: 'bearer',
  status: 'pending',
  reason: 'To read the repo',
  requestedByAgent: 'A1',
  taskId: 'T1',
  createdAt: '2026-01-01T00:00:00.000Z',
  setAt: null,
  pathPrefixes: [],
  agentIds: [],
  unscopedDefault: false,
  respectExistingAuth: false,
  askEachTime: false,
  allowUnattended: false,
  injections: [],
};
const OTHER: SecretSummary = {
  ...ROW,
  id: '22222222-2222-4222-8222-222222222222',
  name: 'other-thread-token',
  taskId: 'T2',
};
const STATE: ChatState = { ...initialChatState, tasks: ['T1'] };
const SAVED_TEXT = 'Saved - @atlas can now use it for api.github.com; it never sees the value.';
const MIXED_SAVED_TEXT =
  'Saved - @atlas can now use it for api.github.com; it never sees the secret values.';
const PUBLIC_NOTE = 'Not secret: shown back in Settings';

function client(rows: SecretSummary[] = [ROW]) {
  return {
    list: jest.fn().mockResolvedValue(rows),
    create: jest.fn(),
    setValue: jest.fn().mockResolvedValue({ ...ROW, status: 'set' }),
    revoke: jest.fn().mockResolvedValue(undefined),
    deleteRecord: jest.fn().mockResolvedValue(undefined),
  };
}

function setup(secrets = client(), agents: Agent[] = [AGENT]) {
  const onUnauthorized = jest.fn();
  const view = render(
    <>
      <SecretRequests
        api={{ secrets } as unknown as Api}
        agents={agents}
        state={STATE}
        onUnauthorized={onUnauthorized}
      />
      <textarea aria-label="Message" />
    </>,
  );
  return { secrets, onUnauthorized, ...view };
}

const valueInput = () => screen.findByLabelText<HTMLInputElement>(/^Value for/);

async function typeAndSave(): Promise<HTMLInputElement> {
  const input = await valueInput();
  fireEvent.change(input, { target: { value: FAKE_VALUE } });
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: /^Save/ })));
  return input;
}

/** The whole page and every current input, where a leaked value would show. */
function expectValueAbsent(container: HTMLElement): void {
  expect(container.innerHTML).not.toContain(FAKE_VALUE);
  expect(document.body.innerHTML).not.toContain(FAKE_VALUE);
  document.querySelectorAll('input').forEach((input) => expect(input.value).toBe(''));
}

describe('SecretRequests', () => {
  it('renders nothing and reads nothing without a secrets client', () => {
    const { container } = render(
      <SecretRequests api={{} as Api} agents={[AGENT]} state={STATE} onUnauthorized={jest.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('shows a card for a pending secret of this thread only', async () => {
    setup(client([ROW, OTHER]));
    const card = await screen.findByRole('region', { name: /github-token/ });
    expect(card).toHaveTextContent('@atlas');
    expect(card).toHaveTextContent('api.github.com');
    expect(card).toHaveTextContent('To read the repo');
    expect(screen.queryByText(/other-thread-token/)).toBeNull();
    expect(screen.getAllByRole('region')).toHaveLength(1);
  });

  it('shows the routing before a value is typed: any path, and No agents for an empty list', async () => {
    setup();
    const card = await screen.findByRole('region', { name: /github-token/ });
    expect(card).toHaveTextContent('Any path');
    expect(card).toHaveTextContent('No agents');
    expect(card).not.toHaveTextContent('All agents');
    expect(card).not.toHaveTextContent('Only this agent');
    expect(screen.getByLabelText(/^Value for/)).toHaveValue('');
  });

  it('lists the requested prefixes and attached agents', async () => {
    const other: Agent = { id: 'A2', handle: 'borealis', status: 'active' };
    setup(client([{ ...ROW, pathPrefixes: ['/repos/a', '/repos/b'], agentIds: ['A1', 'A2'] }]), [
      AGENT,
      other,
    ]);
    const card = await screen.findByRole('region', { name: /github-token/ });
    expect(card).toHaveTextContent('/repos/a, /repos/b');
    expect(card).toHaveTextContent('@atlas, @borealis');
    expect(card).not.toHaveTextContent('Only this agent');
  });

  it('says Only this agent when the attached agent is the requester', async () => {
    setup(client([{ ...ROW, agentIds: ['A1'] }]));
    const card = await screen.findByRole('region', { name: /github-token/ });
    expect(card).toHaveTextContent('@atlas (Only this agent)');
  });

  it('falls back to a generic name for an agent it does not know', async () => {
    setup(client(), []);
    const card = await screen.findByRole('region', { name: /github-token/ });
    expect(card).toHaveTextContent('An agent');
  });

  it('uses a password input that browsers should not fill or spell-check', async () => {
    setup();
    const input = await valueInput();
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveAttribute('autocomplete', 'off');
    expect(input).toHaveAttribute('spellcheck', 'false');
    expect(screen.queryByText(PUBLIC_NOTE)).toBeNull();
    expect(screen.getByText(/The agent never sees it\./)).toBeVisible();
  });

  it('fills a headers secret with one input per header and sends the values in order', async () => {
    const injections: SecretSummary['injections'] = [
      { in: 'header', name: 'X-Api-Key', secret: true },
      { in: 'header', name: 'X-Org', secret: false },
    ];
    const secrets = client([{ ...ROW, scheme: 'headers', injections }]);
    const { container } = setup(secrets);
    const key = await screen.findByLabelText('X-Api-Key');
    const org = screen.getByLabelText('X-Org');
    expect(screen.getByRole('group', { name: 'Value for github-token' })).toContainElement(org);
    expect(key).toHaveAttribute('type', 'password');
    expect(org).toHaveAttribute('type', 'text');
    expect(org).toHaveAccessibleDescription(PUBLIC_NOTE);
    expect(key).not.toHaveAccessibleDescription();
    expect(screen.getAllByText(PUBLIC_NOTE)).toHaveLength(1);
    expect(screen.getByText(/never sees the secret values; responses can show/)).toBeVisible();
    const save = screen.getByRole('button', { name: /^Save/ });
    fireEvent.change(key, { target: { value: FAKE_VALUE } });
    expect(save).toBeDisabled();
    fireEvent.change(org, { target: { value: 'acme' } });
    secrets.list.mockResolvedValue([]);
    await act(async () => void fireEvent.click(save));
    expect(secrets.setValue).toHaveBeenCalledWith(ROW.id, [FAKE_VALUE, 'acme']);
    expect(screen.getByText(MIXED_SAVED_TEXT)).toBeInTheDocument();
    expectValueAbsent(container);
  });

  it('disables Save until a value is typed', async () => {
    setup();
    await valueInput();
    expect(screen.getByRole('button', { name: /^Save/ })).toBeDisabled();
  });

  it('saves with PUT, clears the input and holds the saved message', async () => {
    const secrets = client();
    const { container } = setup(secrets);
    await valueInput();
    secrets.list.mockResolvedValue([]);
    await typeAndSave();
    expect(secrets.setValue).toHaveBeenCalledWith(ROW.id, FAKE_VALUE);
    expect(secrets.list).toHaveBeenCalledTimes(2);
    expect(screen.getByText(SAVED_TEXT)).toBeInTheDocument();
    expectValueAbsent(container);
  });

  it('clears the input before the save answers', async () => {
    const secrets = client();
    let answer: (row: SecretSummary) => void = () => undefined;
    secrets.setValue.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const { container } = setup(secrets);
    const input = await typeAndSave();
    expect(input.value).toBe('');
    expectValueAbsent(container);
    await act(async () => answer({ ...ROW, status: 'set' }));
  });

  it('clears the value on failure and shows a fixed message', async () => {
    const secrets = client();
    secrets.setValue.mockRejectedValueOnce(
      new ApiError(503, 'unknown', 'secrets_unavailable', { message: FAKE_VALUE }),
    );
    const { container } = setup(secrets);
    const input = await typeAndSave();
    expect(input.value).toBe('');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not reach the secret store. Try again.',
    );
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText(SAVED_TEXT)).toBeNull();
    expectValueAbsent(container);
  });

  it('never puts the value in a fetch URL, a log or the console', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ code: 'secrets_unavailable' }),
    });
    const original = globalThis.fetch;
    globalThis.fetch = fetchMock;
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      jest.spyOn(console, level).mockImplementation(() => undefined),
    );
    const { secretsApi } = jest.requireActual<typeof import('../secretsApi')>('../secretsApi');
    const secrets = secretsApi({ apiUrl: 'http://api', ingestionUrl: '', getToken: () => 'tok' });
    jest.spyOn(secrets, 'list').mockResolvedValue([ROW]);
    render(
      <SecretRequests
        api={{ secrets } as unknown as Api}
        agents={[AGENT]}
        state={STATE}
        onUnauthorized={jest.fn()}
      />,
    );
    await typeAndSave();
    await screen.findByRole('alert');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).not.toContain(FAKE_VALUE);
    expect(JSON.parse(init.body)).toEqual({ value: FAKE_VALUE });
    logs.forEach((spy) => {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(FAKE_VALUE);
      spy.mockRestore();
    });
    globalThis.fetch = original;
  });

  it('dismisses with DELETE and removes the card', async () => {
    const secrets = client();
    setup(secrets);
    await valueInput();
    secrets.list.mockResolvedValue([]);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /^Dismiss/ })));
    expect(secrets.revoke).toHaveBeenCalledWith(ROW.id);
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
  });

  it('keeps the card and says why when Dismiss fails', async () => {
    const secrets = client();
    secrets.revoke.mockRejectedValueOnce(new ApiError(502, 'unknown', 'bad_gateway'));
    setup(secrets);
    await valueInput();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /^Dismiss/ })));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach');
    expect(screen.getByRole('region', { name: /github-token/ })).toBeInTheDocument();
  });

  it('closes the saved message and hands focus to the composer', async () => {
    const secrets = client();
    setup(secrets);
    await valueInput();
    secrets.list.mockResolvedValue([]);
    await typeAndSave();
    const close = await screen.findByRole('button', { name: /^Close/ });
    expect(close).toHaveFocus();
    await act(async () => void fireEvent.click(close));
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
  });

  it('signs out when the session ended during a save', async () => {
    const secrets = client();
    secrets.setValue.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    const { onUnauthorized, container } = setup(secrets);
    await typeAndSave();
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
    expectValueAbsent(container);
  });
});

describe('where the cards appear', () => {
  const ROOM = {
    id: 'R1',
    title: 'Launch',
    lead_agent_id: 'A1',
    archived_at: null,
  } as unknown as Room;

  function chatApi(secrets: ReturnType<typeof client>) {
    return {
      secrets,
      getLatestThreadEvents: jest
        .fn()
        .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] }),
      listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
      listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
      postMessage: jest.fn().mockResolvedValue(undefined),
      getRoom: jest.fn().mockResolvedValue({ room: ROOM, members: [] }),
    } as unknown as Api;
  }

  function capture() {
    const handlers: { current?: StreamHandlers } = {};
    const stream = (h: StreamHandlers) => {
      handlers.current = h;
      return () => undefined;
    };
    const created = (threadId: string) =>
      act(async () =>
        handlers.current?.onEvent({
          id: 'C1',
          type: 'task.created',
          payload: { taskId: 'T1', threadId },
        }),
      );
    return { stream, created };
  }

  function renderConversation(api: Api, stream: (h: StreamHandlers) => () => void) {
    render(
      <Conversation
        agent={AGENT}
        agents={[AGENT]}
        api={api}
        stream={stream}
        newId={() => 'NEW'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        onOpenAgentChat={jest.fn()}
      />,
    );
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('shows up in a chat with no event after the task started, by the poll', async () => {
    const secrets = client([]);
    const { stream, created } = capture();
    renderConversation(chatApi(secrets), stream);
    await act(async () => undefined);
    await created('NEW');
    expect(screen.queryByRole('region', { name: /github-token/ })).toBeNull();
    secrets.list.mockResolvedValue([ROW]);
    await act(async () => void jest.advanceTimersByTime(SECRET_POLL_MS));
    expect(screen.getByRole('region', { name: /github-token/ })).toBeInTheDocument();
  });

  it('shows nothing in a chat whose api has no secrets client', async () => {
    const { stream } = capture();
    renderConversation({ ...chatApi(client()), secrets: undefined }, stream);
    await act(async () => undefined);
    expect(screen.queryByRole('region', { name: /Secret/ })).toBeNull();
  });

  it('shows up in a room for a task of that room', async () => {
    const { stream, created } = capture();
    const secrets = client();
    render(
      <RoomPane
        room={ROOM}
        agents={[AGENT]}
        agent={AGENT}
        api={chatApi(secrets)}
        stream={stream}
        newId={() => 'NEW'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        mobile={false}
        drawer={{ open: false, show: jest.fn() } as never}
      />,
    );
    await act(async () => undefined);
    expect(screen.queryByRole('region', { name: /github-token/ })).toBeNull();
    await created('R1');
    expect(screen.getByRole('region', { name: /github-token/ })).toBeInTheDocument();
  });
});
