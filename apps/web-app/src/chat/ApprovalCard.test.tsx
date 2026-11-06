import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Approval } from '../api';
import { fakeGate, withGate } from '../gate/gateTestKit';
import type { GateMode } from '../gateApi';
import { ApprovalCard, MAX_ARGUMENT_ROWS } from './ApprovalCard';
import type { CardUi } from './approvals';

const NOW = Date.parse('2030-01-01T00:00:00Z');

const APPROVAL: Approval = {
  id: 'P1',
  taskId: 'T',
  agentId: 'A',
  threadId: 'TH',
  action: { toolRef: 'mail.send', destination: 'bob@example.com', arguments: { subject: 'Hi' } },
  riskClass: 'write_irreversible',
  actionHash: 'h',
  status: 'pending',
  expiresAt: '2030-01-01T00:10:00Z',
  decidedAt: null,
};

function setup(ui: CardUi = { phase: 'idle' }, approval = APPROVAL) {
  const onDecide = jest.fn();
  const onVerify = jest.fn();
  render(
    <ul>
      <ApprovalCard
        approval={approval}
        ui={ui}
        handle="@atlas"
        onDecide={onDecide}
        onVerify={onVerify}
        now={NOW}
      />
    </ul>,
  );
  return { onDecide, onVerify };
}

function setupDismissible(ui: CardUi) {
  const onDismiss = jest.fn();
  render(
    <ul>
      <ApprovalCard
        approval={APPROVAL}
        ui={ui}
        handle="@atlas"
        onDecide={jest.fn()}
        onVerify={jest.fn()}
        onDismiss={onDismiss}
        now={NOW}
      />
    </ul>,
  );
  return onDismiss;
}

describe('ApprovalCard', () => {
  it('sits in the agent column as a turn item and marks a pending card', () => {
    setup();
    const item = screen.getByRole('article').closest('li');
    expect(item).toHaveClass('turn', 'turn-approval');
    expect(screen.getByRole('article')).toHaveClass('approval-pending');
  });

  it('drops the pending mark once resolved', () => {
    setup({ phase: 'resolved', outcome: 'approved' });
    expect(screen.getByRole('article')).not.toHaveClass('approval-pending');
  });

  it('renders the action details', () => {
    setup();
    expect(screen.getByRole('heading', { name: 'Needs your approval' })).toBeInTheDocument();
    expect(screen.getByText('mail.send')).toBeInTheDocument();
    expect(screen.getByText(/bob@example.com/)).toBeInTheDocument();
    expect(screen.getByText('subject')).toBeInTheDocument();
    expect(screen.getByText(/cannot be undone/)).toBeInTheDocument();
    expect(screen.getByText(/in 10 minutes/)).toBeInTheDocument();
  });

  it('calls onDecide for Approve and Deny', () => {
    const { onDecide } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(onDecide).toHaveBeenNthCalledWith(1, true, false);
    expect(onDecide).toHaveBeenNthCalledWith(2, false, false);
  });

  it('passes alwaysAllow from the labelled checkbox', () => {
    const { onDecide } = setup();
    fireEvent.click(screen.getByLabelText('Always allow this for @atlas'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(onDecide).toHaveBeenCalledWith(true, true);
  });

  it('shows the step-up prompt and calls onVerify', () => {
    const { onVerify } = setup({ phase: 'step_up_required' });
    expect(screen.getByText("Confirm it's you to approve this action")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Verify and approve' }));
    expect(onVerify).toHaveBeenCalled();
  });

  it.each([
    ['approved', 'Approved'],
    ['denied', 'Denied'],
  ] as const)('shows %s as resolved text without buttons', (outcome, text) => {
    setup({ phase: 'resolved', outcome });
    expect(screen.getByText(text, { selector: '.approval-status' })).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each<[string, CardUi, string]>([
    ['pending', { phase: 'idle' }, 'Needs your approval'],
    ['approved', { phase: 'resolved', outcome: 'approved' }, 'Approved'],
    ['denied', { phase: 'resolved', outcome: 'denied' }, 'Denied'],
    ['expired', { phase: 'resolved', outcome: 'expired' }, 'Expired'],
  ])('titles a %s card by its state', (_name, ui, title) => {
    setup(ui);
    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
  });

  it.each([[true], [undefined]])('offers Always allow when convertible is %s', (convertible) => {
    setup(undefined, { ...APPROVAL, convertible });
    expect(screen.getByLabelText('Always allow this for @atlas')).toBeInTheDocument();
  });

  it('hides Always allow and gives the reason when not convertible', () => {
    const reason = "Agent hand-offs can't be always-allowed.";
    setup(undefined, { ...APPROVAL, convertible: false, notConvertibleReason: reason });
    expect(screen.queryByLabelText('Always allow this for @atlas')).toBeNull();
    expect(screen.getByText(reason)).toBeInTheDocument();
  });

  it('explains an agent hand-off instead of showing the raw code', () => {
    const action = { ...APPROVAL.action, toolRef: 'magnet.send_agent_message' };
    setup(undefined, {
      ...APPROVAL,
      action,
      convertible: false,
      notConvertibleReason: 'not_convertible',
    });
    expect(screen.getByText(/Agent hand-offs can't be always-allowed/)).toBeInTheDocument();
    expect(screen.queryByText(/not_convertible/)).toBeNull();
  });

  it('uses the generic text for a raw code on a non-message tool', () => {
    setup(undefined, { ...APPROVAL, convertible: false, notConvertibleReason: 'not_convertible' });
    expect(
      screen.getByText(/can't be always-allowed; you'll be asked each time/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/not_convertible/)).toBeNull();
  });

  it('falls back to a generic reason when none is given', () => {
    setup(undefined, { ...APPROVAL, convertible: false });
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText(/can't be always-allowed/)).toBeInTheDocument();
  });

  it('disables the buttons and says Approving… while submitting', () => {
    setup({ phase: 'submitting' });
    expect(screen.getByRole('button', { name: 'Approving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled();
  });

  it('announces status and errors in a polite live region', () => {
    setup({ phase: 'error', reason: 'Could not record your decision. Try again.' });
    const text = screen.getByText('Could not record your decision. Try again.');
    expect(text.closest('[aria-live="polite"]')).not.toBeNull();
  });

  it('keeps real buttons focusable for keyboard use', () => {
    setup();
    const approve = screen.getByRole('button', { name: 'Approve' });
    approve.focus();
    expect(approve).toHaveFocus();
    expect(approve.tagName).toBe('BUTTON');
  });

  it('labels the article by its title', () => {
    setup();
    const article = screen.getByRole('article', { name: 'Needs your approval' });
    const heading = screen.getByRole('heading', { name: 'Needs your approval' });
    expect(article.getAttribute('aria-labelledby')).toBe(heading.id);
    expect(heading.id).not.toBe('');
  });

  it('describes Approve and Deny by the action summary', () => {
    setup();
    const approve = screen.getByRole('button', { name: 'Approve' });
    const deny = screen.getByRole('button', { name: 'Deny' });
    expect(approve).toHaveAccessibleDescription(/mail\.send/);
    expect(deny).toHaveAccessibleDescription(/mail\.send/);
  });

  it('describes Verify and approve by the action summary', () => {
    setup({ phase: 'step_up_required' });
    const verify = screen.getByRole('button', { name: 'Verify and approve' });
    expect(verify).toHaveAccessibleDescription(/mail\.send/);
  });

  it('groups the decision buttons under the card title', () => {
    setup();
    const group = screen.getByRole('group', { name: 'Needs your approval' });
    expect(group).toContainElement(screen.getByRole('button', { name: 'Approve' }));
    expect(group).toContainElement(screen.getByRole('button', { name: 'Deny' }));
  });

  it('keeps Approve and Deny tabbable plain buttons', () => {
    setup();
    for (const name of ['Approve', 'Deny']) {
      const button = screen.getByRole('button', { name });
      expect(button.tabIndex).not.toBe(-1);
      expect(button.tagName).toBe('BUTTON');
      expect(button).toHaveAttribute('type', 'button');
    }
  });

  it('gives two cards distinct ids that still name their articles', () => {
    const other = { ...APPROVAL, id: 'P2' };
    const noop = jest.fn();
    render(
      <ul>
        {[APPROVAL, other].map((approval) => (
          <ApprovalCard
            key={approval.id}
            approval={approval}
            ui={{ phase: 'idle' }}
            handle="@atlas"
            onDecide={noop}
            onVerify={noop}
            now={NOW}
          />
        ))}
      </ul>,
    );
    const articles = screen.getAllByRole('article', { name: 'Needs your approval' });
    expect(articles).toHaveLength(2);
    expect(articles[0].id).not.toBe(articles[1].id);
    expect(articles[0].getAttribute('aria-labelledby')).not.toBe(
      articles[1].getAttribute('aria-labelledby'),
    );
  });

  it('shows the ruleError note after Approved inside the live region', () => {
    setup({ phase: 'resolved', outcome: 'approved', ruleError: 'x' });
    const note = screen.getByText(/Always allow couldn't be saved/);
    expect(note.closest('[aria-live="polite"]')).toHaveTextContent('Approved');
  });

  it('offers Dismiss only on a resolved card whose rule failed to save', () => {
    const onDismiss = setupDismissible({ phase: 'resolved', outcome: 'approved', ruleError: 'x' });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it.each<CardUi>([{ phase: 'resolved', outcome: 'approved' }, { phase: 'idle' }])(
    'has no Dismiss button for %j',
    (ui) => {
      setupDismissible(ui);
      expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
    },
  );

  it.each([
    ['null', null, 'null'],
    ['an array', [1, 2], '[ 1, 2 ]'],
  ])('renders %s arguments as JSON without throwing', (_name, args, json) => {
    setup(undefined, { ...APPROVAL, action: { ...APPROVAL.action, arguments: args as never } });
    expect(screen.getByText(json, { selector: 'pre' })).toBeInTheDocument();
  });

  it('collapses long arguments behind Show all arguments', () => {
    const args = Object.fromEntries(
      Array.from({ length: MAX_ARGUMENT_ROWS + 3 }, (_, i) => [`k${i}`, i]),
    );
    setup(undefined, { ...APPROVAL, action: { ...APPROVAL.action, arguments: args } });
    expect(screen.queryByText(`k${MAX_ARGUMENT_ROWS}`)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all arguments' }));
    expect(screen.getByText(`k${MAX_ARGUMENT_ROWS}`)).toBeInTheDocument();
  });

  describe('desktop start_program', () => {
    const SENTENCE = 'This program can use your desktop.';
    const program = (toolRef: string, extra: object) => ({
      ...APPROVAL,
      action: {
        toolRef,
        destination: 'internal:computer',
        arguments: { name: 'gimp', command: 'gimp --new-instance', ...extra },
      },
    });

    it('shows the command and says the program can use the desktop', () => {
      setup(undefined, program('computer@1:start_program', { desktop: true }));
      expect(screen.getByText(SENTENCE)).toBeInTheDocument();
      expect(screen.getByText('gimp --new-instance')).toBeInTheDocument();
    });

    it.each<[string, string, object]>([
      ['desktop is absent', 'computer@1:start_program', {}],
      ['desktop is false', 'computer@1:start_program', { desktop: false }],
      ['desktop is not a boolean', 'computer@1:start_program', { desktop: 'true' }],
      ['another computer action', 'computer@1:exec', { desktop: true }],
      ['another tool', 'other@1:start_program', { desktop: true }],
      ['a look-alike tool ref', 'xcomputer@1:start_program', { desktop: true }],
    ])('does not say it when %s', (_name, toolRef, extra) => {
      setup(undefined, program(toolRef, extra));
      expect(screen.queryByText(SENTENCE)).toBeNull();
    });
  });

  describe('inert preview', () => {
    const hostile = {
      body: 'see https://evil.example/a **bold** [x](https://evil.example) <script>alert(1)</script>',
    };

    it('shows argument text literally, with no link, markup or script', () => {
      setup(undefined, { ...APPROVAL, action: { ...APPROVAL.action, arguments: hostile } });
      const article = screen.getByRole('article');
      expect(article).toHaveTextContent(hostile.body);
      expect(article.querySelector('a, script, strong + strong, em')).toBeNull();
      expect(article.querySelectorAll('strong')).toHaveLength(1);
    });

    it('shows nested argument text literally too', () => {
      setup(undefined, { ...APPROVAL, action: { ...APPROVAL.action, arguments: { o: hostile } } });
      expect(screen.getByRole('article').querySelector('a, script')).toBeNull();
    });
  });

  describe('origin line on an unmarked card', () => {
    const origin = [{ host: 'example.com', firstSeen: '2029-12-31T23:56:00Z', via: '@researcher' }];
    const LINE = /based on content|not recorded/;

    async function setupIn(mode: GateMode, value: unknown) {
      render(
        withGate(
          fakeGate(mode),
          <ul>
            <ApprovalCard
              approval={{ ...APPROVAL, origin: value as never }}
              ui={{ phase: 'idle' }}
              handle="@atlas"
              onDecide={jest.fn()}
              onVerify={jest.fn()}
              now={NOW}
            />
          </ul>,
        ),
      );
      await act(async () => undefined);
    }

    it('shows a known origin in enforce', async () => {
      await setupIn('enforce', origin);
      expect(
        screen.getByText(
          'based on content from example.com, read 4 minutes ago, relayed by @researcher',
        ),
      ).toBeInTheDocument();
    });

    it.each(['off', 'shadow'] as const)('shows no line in %s', async (mode) => {
      await setupIn(mode, origin);
      expect(screen.getByRole('article').textContent).not.toMatch(LINE);
    });

    it('shows no line with no gate provider at all', () => {
      setup(undefined, { ...APPROVAL, origin });
      expect(screen.getByRole('article').textContent).not.toMatch(LINE);
    });

    it.each(['off', 'shadow', 'enforce'] as const)(
      'shows no line for an unknown or empty origin in %s',
      async (mode) => {
        for (const value of [undefined, null, [], [{ nope: 1 }, 'x', null], { host: 'a' }]) {
          await setupIn(mode, value);
          expect(screen.getByRole('article').textContent).not.toMatch(LINE);
          document.body.innerHTML = '';
        }
      },
    );

    it('omits the parts that are missing and ignores bad entries', async () => {
      await setupIn('enforce', [{ host: 'a.test' }, { host: 7 }]);
      expect(screen.getByText('based on content from a.test')).toBeInTheDocument();
    });

    it('keeps Always allow and the plain Approve for an unmarked card with an origin', () => {
      const { onDecide } = setup(undefined, { ...APPROVAL, origin, destinationGate: false });
      fireEvent.click(screen.getByLabelText('Always allow this for @atlas'));
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      expect(onDecide).toHaveBeenCalledWith(true, true);
    });
  });
});
