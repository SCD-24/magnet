import { act, fireEvent, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import { ATLAS, BOREALIS, SET, answer, cell, setup, shared } from './whereTestKit';

const withheld = (over: Record<string, unknown> = {}) =>
  shared({ state: 'withheld_shared_computer', rootNow: true, ...over });
const click = async (element: HTMLElement) => {
  await act(async () => void fireEvent.click(element));
  await act(async () => undefined);
};
const openAll = () =>
  within(cell()).getByRole('button', { name: 'Open to all agents github-token' });

describe('Withheld on the shared computer: the body and the two fixes', () => {
  it('shows who is affected and why without opening Details', async () => {
    await setup(answer([withheld()]), { give: jest.fn() });
    expect(
      within(cell()).getByText(
        "@atlas can't use github-token here. Magnet doesn't send a secret limited to certain agents from a computer shared with root, because root can pretend to be another agent.",
      ),
    ).toBeVisible();
    expect(within(cell()).getByText('Fix it one of two ways:')).toBeVisible();
    expect(
      within(cell()).getByText('Every agent can then use it, including one with root.'),
    ).toBeVisible();
  });

  it('puts the own-computer button before Open to all agents, and the cause line after both', async () => {
    await setup(answer([withheld()]), { give: jest.fn() });
    const own = within(cell()).getByRole('button', { name: /^Give @atlas its own computer/ });
    const all = openAll();
    const last = within(cell()).getByText(
      'If you turn root off for every agent here, it comes back.',
    );
    const details = within(cell()).getByRole('button', { name: 'Details' });
    const follows = (a: HTMLElement, b: HTMLElement) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(own, all)).toBe(true);
    expect(follows(all, last)).toBe(true);
    expect(follows(last, details)).toBe(true);
  });

  it('caps the names in the body at three and says how many more', async () => {
    const many = ['A1', 'A2', 'A3', 'A4', 'A5'];
    await setup(answer([withheld({ agentIds: many })]), { give: jest.fn() });
    expect(
      within(cell()).getByText(/^@atlas, @borealis, @cygnus and 2 more can't use/),
    ).toBeVisible();
  });

  it.each([
    ['root before', { rootBefore: true }, 'Turning root off does not bring it back.'],
    [
      'root unknown',
      { rootNow: undefined, rootBefore: undefined },
      'Turning root off may not bring it back.',
    ],
  ])('ends with the cause line for %s', async (_name, over, line) => {
    await setup(answer([withheld(over)]), { give: jest.fn() });
    expect(within(cell()).getByText(line)).toBeVisible();
  });

  it('keeps Details for the background only', async () => {
    await setup(answer([withheld()]), { give: jest.fn() });
    expect(within(cell()).getByText(/^Off means Magnet keeps this secret off/)).not.toBeVisible();
  });

  it('offers Open to all agents only on a withheld shared line', async () => {
    await setup(answer([shared({ state: 'needs_window' })]), { give: jest.fn() });
    expect(within(cell()).queryByRole('button', { name: /Open to all agents/ })).toBeNull();
  });

  it('still offers Open to all agents, without the lead-in, when the app cannot open the Computer tab', async () => {
    await setup(answer([withheld()]));
    expect(openAll()).toBeInTheDocument();
    expect(within(cell()).queryByText('Fix it one of two ways:')).toBeNull();
    expect(within(cell()).queryByRole('button', { name: /its own computer/ })).toBeNull();
  });
});

describe('Open to all agents', () => {
  it('asks first, naming the cost, with focus on Cancel; Escape cancels and restores focus', async () => {
    const view = await setup(answer([withheld()]), { give: jest.fn() });
    await click(openAll());
    const group = screen.getByRole('group', { name: 'Confirm opening github-token to all agents' });
    expect(
      within(group).getByText(
        'Let every agent use github-token? That includes an agent with root, and every agent with its own computer.',
      ),
    ).toBeVisible();
    expect(within(group).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(view.secrets.updateRouting).not.toHaveBeenCalled();
    fireEvent.keyDown(within(group).getByRole('button', { name: 'Cancel' }), { key: 'Escape' });
    expect(screen.queryByRole('group', { name: /Confirm opening/ })).toBeNull();
    expect(openAll()).toHaveFocus();
  });

  it('on confirm saves only agentIds [], says so in the status and moves focus to Edit routing', async () => {
    const view = await setup(answer([withheld()]), { give: jest.fn() });
    view.secrets.body = answer([shared({ agentIds: ['A1', 'A2'] })]);
    await click(openAll());
    await click(
      within(screen.getByRole('group', { name: /Confirm opening/ })).getByRole('button', {
        name: 'Open to all agents',
      }),
    );
    expect(view.secrets.updateRouting).toHaveBeenCalledWith(SET.id, { agentIds: [] });
    expect(view.secrets.updateRouting).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('github-token is now open to all agents.');
    expect(screen.queryByRole('group', { name: /Confirm opening/ })).toBeNull();
    expect(document.getElementById(`secret-${SET.id}-edit-routing`)).toHaveFocus();
  });

  it('shows the failure under the button, closes the question and leaves the secret alone', async () => {
    const view = await setup(answer([withheld()]), { give: jest.fn() });
    view.secrets.updateRouting.mockRejectedValue(new ApiError(409, 'conflict'));
    await click(openAll());
    await click(
      within(screen.getByRole('group', { name: /Confirm opening/ })).getByRole('button', {
        name: 'Open to all agents',
      }),
    );
    expect(within(cell()).getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: /Confirm opening/ })).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('');
    expect(openAll()).toBeInTheDocument();
  });

  it('is not offered to other agents lists: unrelated secret rows keep their own button', async () => {
    await setup(answer([withheld({ agentIds: ['A1', 'A2'] })]), {
      give: jest.fn(),
      agents: [ATLAS, BOREALIS],
    });
    expect(within(cell()).getAllByRole('button', { name: /Open to all agents/ })).toHaveLength(1);
    expect(
      within(cell()).getByRole('button', { name: /^Give an agent its own computer/ }),
    ).toBeInTheDocument();
  });
});
