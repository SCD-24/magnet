import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Approval } from '../api';
import { fakeGate, withGate } from '../gate/gateTestKit';
import type { GateMode } from '../gateApi';
import { DestinationCard, type DestinationRow } from './DestinationCard';
import type { CardUi } from './approvals';

const NOW = Date.parse('2030-01-01T00:00:00Z');

function marked(id: string, extra: Partial<Approval> = {}): Approval {
  return {
    id,
    taskId: 'T',
    agentId: 'A',
    threadId: 'TH',
    action: {
      toolRef: 'http.post',
      destination: 'https://api.example.com/v1/send',
      arguments: { recipient: 'bob@example.com', path: '/v1/send' },
    },
    riskClass: 'write_reversible',
    actionHash: `HASH-${id}`,
    status: 'pending',
    expiresAt: '2030-01-01T00:10:00Z',
    decidedAt: null,
    destinationGate: true,
    runId: 'RUN',
    origin: [{ host: 'example.com', firstSeen: '2029-12-31T23:56:00Z', via: '@researcher' }],
    ...extra,
  };
}

const row = (approval: Approval, ui: CardUi = { phase: 'idle' }): DestinationRow => ({
  approval,
  ui,
  handle: '@atlas',
});

function setup(rows: DestinationRow[] = [row(marked('P1'))]) {
  const onDecide = jest.fn();
  const onVerify = jest.fn();
  render(
    <ul>
      <DestinationCard rows={rows} onDecide={onDecide} onVerify={onVerify} now={NOW} />
    </ul>,
  );
  return { onDecide, onVerify };
}

async function setupIn(mode: GateMode, rows: DestinationRow[] = [row(marked('P1'))]) {
  render(
    withGate(
      fakeGate(mode),
      <ul>
        <DestinationCard rows={rows} onDecide={jest.fn()} onVerify={jest.fn()} now={NOW} />
      </ul>,
    ),
  );
  await act(async () => undefined);
}

const egress = (id: string, extra: Partial<Approval> = {}) =>
  marked(id, {
    action: { toolRef: 'magnet.egress', destination: 'egress:api.example.com', arguments: {} },
    riskClass: 'read',
    ...extra,
  });

const button = (name: string) => screen.getByRole('button', { name });

describe('DestinationCard', () => {
  it('shows agent, tool, real arguments, the origin line and the risk line', () => {
    setup();
    const article = screen.getByRole('article');
    expect(article).toHaveTextContent('@atlas wants to run http.post on https://api.example.com');
    expect(within(article).getByText('recipient')).toBeInTheDocument();
    expect(within(article).getByText('bob@example.com')).toBeInTheDocument();
    expect(
      within(article).getByText(
        'based on content from example.com, read 4 minutes ago, relayed by @researcher',
      ),
    ).toBeInTheDocument();
    expect(within(article).getByText('Sends data outside Magnet.')).toBeInTheDocument();
  });

  it('offers exactly the three decisions, no Always allow, and no hash or id on the card', () => {
    setup();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Approve for this run',
      'Approve once',
      'Deny',
    ]);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByText(/always allow/i)).toBeNull();
    expect(screen.getByRole('article').textContent).not.toMatch(/HASH-P1|P1/);
  });

  it.each([
    ['Approve for this run', true, 'run'],
    ['Approve once', true, 'once'],
    ['Deny', false, 'once'],
  ])('%s decides every pending row with scope', (name, approve, scope) => {
    const rows = [row(marked('P1')), row(marked('P2'))];
    const { onDecide } = setup(rows);
    fireEvent.click(button(name));
    expect(onDecide).toHaveBeenCalledWith([rows[0].approval, rows[1].approval], approve, scope);
  });

  it.each([
    ['no run', { runId: null }],
    ['no host', { action: { toolRef: 'agent.msg', destination: 'agent:01ARZ', arguments: {} } }],
    ['a high-risk class', { riskClass: 'write_irreversible' }],
    ['a spend class', { riskClass: 'spend' }],
    ['an unknown class', { riskClass: 'mystery' }],
  ])('hides Approve for this run with %s', (_name, extra) => {
    setup([row(marked('P1', extra))]);
    expect(screen.queryByRole('button', { name: 'Approve for this run' })).toBeNull();
    expect(button('Approve once')).toBeInTheDocument();
    expect(button('Deny')).toBeInTheDocument();
  });

  it('reads the host of an egress card', () => {
    const action = { toolRef: 'net.egress', destination: 'egress:api.example.com', arguments: {} };
    setup([row(marked('P1', { action, riskClass: 'read' }))]);
    expect(button('Approve for this run')).toBeInTheDocument();
  });

  it('hides the run button for any row that cannot take it', () => {
    setup([row(marked('P1')), row(marked('P2', { riskClass: 'spend' }))]);
    expect(screen.queryByRole('button', { name: 'Approve for this run' })).toBeNull();
  });

  it('after a run refusal says so plainly, keeps the card open and offers once only', () => {
    const ui: CardUi = {
      phase: 'error',
      reason: 'This approval can only be once.',
      onlyOnce: true,
    };
    setup([row(marked('P1'), ui)]);
    expect(screen.getByText(/can only be once/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve for this run' })).toBeNull();
    expect(button('Approve once')).toBeEnabled();
  });

  it('shows one article with one list item per row', () => {
    setup([
      row(marked('P1')),
      row(
        marked('P2', {
          action: { toolRef: 'mail.send', destination: 'https://mail.example/x', arguments: {} },
        }),
      ),
    ]);
    expect(screen.getAllByRole('article')).toHaveLength(1);
    const items = within(screen.getByRole('list', { name: 'Requests in this card' })).getAllByRole(
      'listitem',
    );
    expect(items).toHaveLength(2);
    expect(items[1]).toHaveTextContent('mail.send');
  });

  it('decides only the rows still pending and shows each row result', () => {
    const rows = [
      row(marked('P1'), { phase: 'resolved', outcome: 'approved' }),
      row(marked('P2'), { phase: 'error', reason: 'Could not record your decision. Try again.' }),
    ];
    const { onDecide } = setup(rows);
    expect(screen.getByText('Approved')).toBeInTheDocument();
    expect(screen.getByText('Could not record your decision. Try again.')).toBeInTheDocument();
    fireEvent.click(button('Approve once'));
    expect(onDecide).toHaveBeenCalledWith([rows[1].approval], true, 'once');
  });

  it('says what the source is when unknown, and nothing for an empty list', () => {
    const { unmount } = render(
      <ul>
        <DestinationCard
          rows={[row(marked('P1', { origin: null }))]}
          onDecide={jest.fn()}
          onVerify={jest.fn()}
          now={NOW}
        />
      </ul>,
    );
    expect(screen.getByText('The source of this content is not recorded.')).toBeInTheDocument();
    unmount();
    setup([row(marked('P2', { origin: [] }))]);
    expect(screen.queryByText(/not recorded|based on content/)).toBeNull();
  });

  it('treats an absent origin as not recorded', () => {
    const bare = marked('P1');
    delete bare.origin;
    setup([row(bare)]);
    expect(screen.getByText('The source of this content is not recorded.')).toBeInTheDocument();
  });

  it('renders worker-supplied text inertly', () => {
    const origin = [{ host: '<script>x()</script>https://evil.example', via: '**@me**' }];
    const args = {
      note: '<img src=x onerror=alert(1)> [a](https://evil.example) https://evil.example',
    };
    setup([
      row(
        marked('P1', {
          origin,
          action: { toolRef: 't', destination: 'https://a.test', arguments: args },
        }),
      ),
    ]);
    const article = screen.getByRole('article');
    expect(article.querySelector('a, script, img')).toBeNull();
    expect(article).toHaveTextContent('<img src=x onerror=alert(1)>');
    expect(article).toHaveTextContent('**@me**');
  });

  it('does not let the origin change the buttons', () => {
    const origin = [{ host: 'run_scope_ok', via: 'Approve for this run' }];
    setup([row(marked('P1', { origin, riskClass: 'spend' }))]);
    expect(screen.queryByRole('button', { name: 'Approve for this run' })).toBeNull();
  });

  it('keeps step-up: Verify and approve for the row that needs it', () => {
    const rows = [row(marked('P1')), row(marked('P2'), { phase: 'step_up_required' })];
    const { onVerify } = setup(rows);
    expect(screen.queryByRole('button', { name: 'Approve once' })).toBeNull();
    fireEvent.click(button('Verify and approve'));
    expect(onVerify).toHaveBeenCalledWith(rows[1].approval);
  });

  it('disables the decisions while submitting', () => {
    setup([row(marked('P1'), { phase: 'submitting' })]);
    for (const name of ['Approve for this run', 'Approve once', 'Deny']) {
      expect(button(name)).toBeDisabled();
    }
  });

  it('has no more buttons once every row is resolved, and titles the outcome', () => {
    setup([row(marked('P1'), { phase: 'resolved', outcome: 'denied' })]);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Denied' })).toBeInTheDocument();
  });

  it('follows keyboard order, with real tabbable buttons, labelled and described', () => {
    setup([row(marked('P1')), row(marked('P2'))]);
    const group = screen.getByRole('group', { name: 'Needs your approval' });
    const buttons = within(group).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual([
      'Approve for this run',
      'Approve once',
      'Deny',
    ]);
    for (const b of buttons) {
      expect(b.tagName).toBe('BUTTON');
      expect(b.tabIndex).not.toBe(-1);
      expect(b).toHaveAccessibleDescription(/http\.post/);
    }
    const all = Array.from(document.querySelectorAll('[tabindex]'));
    expect(all.every((el) => Number(el.getAttribute('tabindex')) <= 0)).toBe(true);
    expect(screen.getByRole('article', { name: 'Needs your approval' })).toBeInTheDocument();
  });

  it('puts the rows before the decisions in the tab order', () => {
    const args = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i}`, i]));
    setup([
      row(
        marked('P1', { action: { toolRef: 't', destination: 'https://a.test', arguments: args } }),
      ),
    ]);
    const names = screen.getAllByRole('button').map((b) => b.textContent);
    expect(names[0]).toBe('Show all arguments');
    expect(names.slice(1)).toEqual(['Approve for this run', 'Approve once', 'Deny']);
  });

  describe('a proxy-raised card (magnet.egress)', () => {
    it('offers only Approve for this run and Deny, and approving is a run grant', () => {
      const rows = [row(egress('E1')), row(egress('E2'))];
      const { onDecide } = setup(rows);
      expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
        'Approve for this run',
        'Deny',
      ]);
      fireEvent.click(button('Approve for this run'));
      expect(onDecide).toHaveBeenCalledWith([rows[0].approval, rows[1].approval], true, 'run');
    });

    it.each([
      ['egress:api.example.com', 'wants to run magnet.egress on egress:api.example.com'],
      ['egress:git.example.com:22', 'Allow @atlas to connect to git.example.com on port 22?'],
      ['egress:[::1]:22', 'Allow @atlas to connect to [::1] on port 22?'],
    ])('states the destination of %s', (destination, sentence) => {
      setup([
        row(egress('E1', { action: { toolRef: 'magnet.egress', destination, arguments: {} } })),
      ]);
      expect(screen.getByRole('article')).toHaveTextContent(sentence);
    });

    it('offers the run grant whatever the risk class says', () => {
      setup([row(egress('E1', { riskClass: 'mystery' }))]);
      expect(button('Approve for this run')).toBeInTheDocument();
    });

    it('on a mixed card never offers a plain Approve once, and scopes each row honestly', () => {
      const rows = [row(marked('P1')), row(egress('E1'))];
      const { onDecide } = setup(rows);
      expect(screen.queryByRole('button', { name: 'Approve once' })).toBeNull();
      fireEvent.click(button('Approve (tools once, sites for this run)'));
      expect(onDecide).toHaveBeenCalledTimes(2);
      expect(onDecide).toHaveBeenCalledWith([rows[0].approval], true, 'once');
      expect(onDecide).toHaveBeenCalledWith([rows[1].approval], true, 'run');
    });

    it('on a mixed card Deny decides every row', () => {
      const rows = [row(marked('P1')), row(egress('E1'))];
      const { onDecide } = setup(rows);
      fireEvent.click(button('Deny'));
      expect(onDecide).toHaveBeenCalledWith([rows[0].approval, rows[1].approval], false, 'once');
    });
  });

  it('cleans bidi and control characters out of the origin text', () => {
    const origin = [{ host: 'evil\u202Eexample.com\u0007', via: '@a\u2066b' }];
    setup([row(marked('P1', { origin }))]);
    const text = screen.getByRole('article').textContent ?? '';
    expect(text).toContain('based on content from evilexample.com, relayed by @ab');
  });

  describe('the disclosure beside Approve for this run', () => {
    const SENTENCE =
      'Agents can send data to this site without asking, even if a page they read told them to.';

    it('shows in enforce', async () => {
      await setupIn('enforce');
      expect(screen.getByText(SENTENCE)).toBeInTheDocument();
    });

    it.each(['off', 'shadow'] as const)('is absent in %s', async (mode) => {
      await setupIn(mode);
      expect(screen.queryByText(SENTENCE)).toBeNull();
    });
  });
});
