import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError, type Api } from '../api';
import { SecretsSection } from './SecretsSection';
import {
  ATLAS,
  PENDING,
  REVOKED,
  SET,
  answer,
  cardOf,
  cell,
  client,
  details,
  own,
  setup,
  shared,
  withWhere,
} from './whereTestKit';

describe('Where it works: one test per state', () => {
  it('A: an own computer is Attached and says nobody else is there', async () => {
    await setup(answer([own()]));
    expect(within(cell()).getByText("@atlas's own computer")).toBeInTheDocument();
    expect(within(cell()).getByText('Attached')).toBeInTheDocument();
    expect(
      within(cell()).getByText('Used on every request to api.github.com.'),
    ).toBeInTheDocument();
    await details(cell());
    expect(
      within(cell()).getByText(
        '@atlas is the only agent on this computer, so no other agent can reach this secret.',
      ),
    ).toBeVisible();
    expect(within(cell()).queryByRole('button', { name: /own computer/ })).toBeNull();
  });

  it('A with prefixes says "under the paths you set"', async () => {
    await setup(answer([own()]), { rows: [{ ...SET, pathPrefixes: ['/repos'] }] });
    expect(
      within(cell()).getByText('Used on requests to api.github.com under the paths you set.'),
    ).toBeInTheDocument();
  });

  it('B: a shared computer, checked agents', async () => {
    await setup(answer([shared()]));
    expect(within(cell()).getByText('Shared computer')).toBeInTheDocument();
    expect(within(cell()).getByText('Attached')).toBeInTheDocument();
    expect(
      within(cell()).getByText('Used on requests to api.github.com from this computer.'),
    ).toBeInTheDocument();
    await details(cell());
    expect(
      within(cell()).getByText(
        'Every checked agent here gets it automatically. This stops if any agent on this computer gets root. An agent with its own computer keeps it.',
      ),
    ).toBeVisible();
  });

  it('B with no agents checked is never Attached: an empty list no longer means every agent', async () => {
    await setup(answer([shared({ agentIds: ['A1', 'A2'] })]), { rows: [{ ...SET, agentIds: [] }] });
    expect(within(cell()).queryByText('Attached')).toBeNull();
    expect(within(cell()).queryByText(/all agents/i)).toBeNull();
    expect(within(cell()).getByText("Can't tell")).toBeInTheDocument();
  });

  it('B for a scoped secret keeps the positive Attached chip', async () => {
    await setup(answer([shared()]));
    const chip = within(cell()).getByText('Attached');
    expect(chip.closest('.where-chip')).toHaveClass('where-tone-positive');
    expect(within(cell()).queryByText(/all agents/i)).toBeNull();
  });

  it('C: withheld, root on now and never used before', async () => {
    await setup(answer([shared({ state: 'withheld_shared_computer', rootNow: true })]));
    expect(within(cell()).getByText('Off on this computer')).toBeInTheDocument();
    expect(
      within(cell()).getByText('An agent on this computer has root turned on.'),
    ).toBeInTheDocument();
    expect(
      within(cell()).getByText(/^@atlas can't use github-token here\. Magnet doesn't send/),
    ).toBeVisible();
    expect(
      within(cell()).getByText('If you turn root off for every agent here, it comes back.'),
    ).toBeVisible();
  });

  it('C: withheld, root used before', async () => {
    await setup(answer([shared({ state: 'withheld_shared_computer', rootBefore: true })]));
    expect(within(cell()).getByText('Root was used on this computer.')).toBeInTheDocument();
    expect(within(cell()).getByText('Turning root off does not bring it back.')).toBeVisible();
  });

  it('C: root now and before reads as root used before, because turning root off will not help', async () => {
    await setup(
      answer([shared({ state: 'withheld_shared_computer', rootNow: true, rootBefore: true })]),
    );
    expect(within(cell()).getByText('Root was used on this computer.')).toBeInTheDocument();
  });

  it('C: neither root flag still says it is off and does not promise a way back', async () => {
    await setup(answer([shared({ state: 'withheld_shared_computer' })]));
    expect(within(cell()).getByText('Not sent from this computer.')).toBeInTheDocument();
    await details(cell());
    expect(within(cell()).queryByText(/it comes back/)).toBeNull();
  });

  it('D: only during a command, no root, no warning line', async () => {
    await setup(answer([shared({ state: 'needs_window' })]));
    expect(within(cell()).getByText('Only during a command')).toBeInTheDocument();
    expect(within(cell()).getByText('Only during a command that asks for it.')).toBeInTheDocument();
    expect(within(cell()).queryByText(/Warning:/)).toBeNull();
    await details(cell());
    expect(
      within(cell()).getByText(/get it only for a command they run with this secret/),
    ).toBeVisible();
    expect(within(cell()).getByText(/after 10 minutes at most\./)).toBeVisible();
  });

  it.each([
    [
      'root now only',
      { rootNow: true },
      'Another agent with root on this computer can also use it while the command runs.',
    ],
    [
      'root before only',
      { rootBefore: true },
      'Root was used on this computer. Another agent with root on this computer can also use it while the command runs.',
    ],
    [
      'both',
      { rootNow: true, rootBefore: true },
      'Another agent with root on this computer can also use it while the command runs.',
    ],
  ])('D: warning line, %s, is always visible and not an alert', async (_name, flags, text) => {
    await setup(answer([shared({ state: 'needs_window', ...flags })]));
    const warning = within(cell()).getByText(text);
    expect(warning).toBeVisible();
    expect(warning.closest('[role="alert"]')).toBeNull();
    expect(within(cell()).getByText('Warning:', { exact: false })).toHaveClass('visually-hidden');
  });

  it.each([
    ['both flags missing', {}],
    ['rootNow missing', { rootBefore: false }],
    ['rootBefore missing', { rootNow: false }],
  ])('D: %s keeps the root warning (unknown is not "no root")', async (_name, flags) => {
    await setup(
      answer([
        {
          ...shared({ state: 'needs_window' }),
          rootNow: undefined,
          rootBefore: undefined,
          ...flags,
        },
      ]),
    );
    const warning = within(cell()).getByText(
      /Magnet couldn't tell whether root is or was used here. If an agent has root, it can also use it while the command runs\./,
    );
    expect(warning).toBeVisible();
    expect(warning.closest('[role="alert"]')).toBeNull();
  });

  it('D: an explicit false for both flags shows no root warning', async () => {
    await setup(answer([shared({ state: 'needs_window' })]));
    expect(within(cell()).queryByText(/root is or was used/)).toBeNull();
  });

  it('C: withheld with the root flags missing does not claim there was no root', async () => {
    await setup(
      answer([
        {
          ...shared({ state: 'withheld_shared_computer' }),
          rootNow: undefined,
          rootBefore: undefined,
        },
      ]),
    );
    expect(
      within(cell()).getByText('Root may be on or may have been used on this computer.'),
    ).toBeInTheDocument();
    await details(cell());
    expect(within(cell()).getByText(/Turning root off may not bring it back/)).toBeVisible();
    expect(within(cell()).queryByText(/it comes back/)).toBeNull();
  });

  it('E: not used here, naming the agents that work elsewhere', async () => {
    await setup(answer([shared({ state: 'secret_not_attached_to_you', agentIds: [] })]), {
      rows: [{ ...SET, agentIds: ['A2'] }],
    });
    expect(within(cell()).getByText('Not in use')).toBeInTheDocument();
    expect(
      within(cell()).getByText('No checked agent works on this computer.'),
    ).toBeInTheDocument();
    await details(cell());
    expect(within(cell()).getByText(/@borealis work on other computers\./)).toBeVisible();
    expect(within(cell()).queryByRole('button', { name: /own computer/ })).toBeNull();
  });

  it('F: no agents checked replaces the computer lines', async () => {
    await setup(answer([shared()], 'no_agents_ticked'));
    expect(within(cell()).getByText('No agents')).toBeInTheDocument();
    expect(within(cell()).getByText('No agent can use this secret.')).toBeInTheDocument();
    expect(within(cell()).queryByText('Shared computer')).toBeNull();
    expect(within(cell()).queryByRole('button', { name: /Check all agents/ })).toBeNull();
    await details(cell());
    expect(
      within(cell()).getByText(
        'No agent can use this secret until you check agents. Check them in "Edit routing".',
      ),
    ).toBeVisible();
  });

  it("G: an unknown state is Can't tell, never Attached", async () => {
    await setup(answer([shared({ state: 'brand_new_state' })]));
    expect(within(cell()).getByText("Can't tell")).toBeInTheDocument();
    expect(within(cell()).queryByText('Attached')).toBeNull();
    expect(within(cell()).getByText("Magnet couldn't check this just now.")).toBeInTheDocument();
    expect(within(cell()).queryByRole('button')).toBeNull();
  });

  it('D: needs_window on an own computer is only during a command, with no root warning', async () => {
    await setup(answer([{ ...own({ state: 'needs_window' }), rootNow: undefined }]));
    expect(within(cell()).getByText("@atlas's own computer")).toBeInTheDocument();
    expect(within(cell()).getByText('Only during a command')).toBeInTheDocument();
    expect(within(cell()).queryByText('Attached')).toBeNull();
    expect(within(cell()).queryByText(/Warning:/)).toBeNull();
  });

  it('G: withheld_shared_computer on an own computer is not understood', async () => {
    await setup(answer([own({ state: 'withheld_shared_computer' })]));
    expect(within(cell()).getByText("Can't tell")).toBeInTheDocument();
  });

  it("G: an unknown secretState and a secret missing from the answer are Can't tell", async () => {
    await setup(answer([shared()], 'fine'));
    expect(within(cell()).getByText("Can't tell")).toBeInTheDocument();
  });

  it("G: a secret the answer does not mention is Can't tell", async () => {
    await setup({ secrets: [] });
    expect(within(cell()).getByText("Can't tell")).toBeInTheDocument();
  });

  it('H: pending and revoked need no state', async () => {
    await setup({ secrets: [] }, { rows: [PENDING, REVOKED] });
    expect(
      within(cell('stripe-key')).getByText('Nothing to attach until you set a value.'),
    ).toBeInTheDocument();
    expect(
      within(cell('old-token')).getByText('Revoked. No agent can use it.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('I: a set secret with no computers', async () => {
    await setup(answer([]));
    expect(
      within(cell()).getByText(
        'The agents you checked have no computer yet, so nothing uses this secret.',
      ),
    ).toBeInTheDocument();
  });

  it('J: every checked agent is archived', async () => {
    await setup(answer([]), { rows: [{ ...SET, agentIds: ['A3'] }] });
    expect(
      within(cell()).getByText(
        'Only archived agents are checked. Check an active agent in Edit routing to use this secret.',
      ),
    ).toBeInTheDocument();
  });
});

describe('Where it works: page states', () => {
  it('shows a skeleton, not a chip, until the state arrives', async () => {
    const secrets = withWhere(client([SET], answer([shared()])));
    let finish: (value: unknown) => void = () => undefined;
    secrets.where.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const listAgents = jest.fn().mockResolvedValue({ agents: [ATLAS], nextPageToken: null });
    render(
      <SecretsSection api={{ secrets, listAgents } as unknown as Api} onUnauthorized={jest.fn()} />,
    );
    await act(async () => undefined);
    expect(within(cell()).getByText('Checking where this works…')).toBeInTheDocument();
    expect(within(cell()).queryByText('Attached')).toBeNull();
    await act(async () => finish({}));
  });

  it("a failed read gives one alert, Can't tell in each row, and Retry reads only the state", async () => {
    const view = await setup(new Error('boom'), {
      rows: [SET, { ...SET, id: '44444444-4444-4444-8444-444444444444', name: 'second' }],
    });
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't check where your secrets work.");
    expect(within(cell('github-token')).getByText("Can't tell")).toBeInTheDocument();
    expect(within(cell('second')).getByText("Can't tell")).toBeInTheDocument();
    const listCalls = view.secrets.list.mock.calls.length;
    view.secrets.body = answer([shared()]);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
    expect(view.secrets.list.mock.calls.length).toBe(listCalls);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(within(cell()).getByText('Attached')).toBeInTheDocument();
  });

  it('a server that does not report the state (404) keeps the page as it was, with no Where block', async () => {
    await setup(new ApiError(404, 'not_found'));
    expect(screen.queryByRole('group', { name: 'Where it works' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText("Can't tell")).toBeNull();
  });

  it('has the Where block after the facts and before the buttons when the state is reported', async () => {
    await setup(answer([shared()]));
    const card = cardOf('github-token');
    const block = within(card).getByRole('group', { name: 'Where it works' });
    const facts = card.querySelector('.secret-card-facts') as HTMLElement;
    const buttons = card.querySelector('.secret-card-actions') as HTMLElement;
    expect(facts.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(block.compareDocumentPosition(buttons) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('reads the state again when the page becomes visible', async () => {
    const view = await setup(answer([shared()]));
    const reads = view.secrets.where.mock.calls.length;
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    expect(view.secrets.where.mock.calls.length).toBe(reads + 1);
  });

  it('reads the state again after a save and adds what it now means to the status', async () => {
    const view = await setup(answer([shared()]));
    view.secrets.body = answer([shared({ state: 'needs_window' })]);
    await act(
      async () => void fireEvent.click(screen.getByRole('button', { name: /^Edit routing/ })),
    );
    await act(
      async () => void fireEvent.click(screen.getByRole('button', { name: /^Save routing/ })),
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      'Routing saved. @atlas now gets it only during a command on the shared computer.',
    );
  });

  it('says a saved secret is off on the shared computer when it is', async () => {
    const view = await setup(answer([shared()]));
    view.secrets.body = answer([shared({ state: 'withheld_shared_computer', rootNow: true })]);
    await act(
      async () => void fireEvent.click(screen.getByRole('button', { name: /^Edit routing/ })),
    );
    await act(
      async () => void fireEvent.click(screen.getByRole('button', { name: /^Save routing/ })),
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      "Routing saved. @atlas can't use it on the shared computer.",
    );
  });

  it('adds nothing to the status when the secret is plainly attached', async () => {
    await setup(answer([shared()]));
    await act(
      async () => void fireEvent.click(screen.getByRole('button', { name: /^Edit routing/ })),
    );
    await act(
      async () => void fireEvent.click(screen.getByRole('button', { name: /^Save routing/ })),
    );
    expect(screen.getByRole('status')).toHaveTextContent(/^Routing saved\.$/);
  });

  it('reads where exactly once on mount without double-fetching when phase changes', async () => {
    const view = await setup(answer([shared()]));
    expect(view.secrets.where).toHaveBeenCalledTimes(1);
  });
});
