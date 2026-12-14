import { act, fireEvent, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import { ATLAS, BOREALIS, SET, answer, cell, setup, shared } from './whereTestKit';

const withheld = (over: Record<string, unknown> = {}) =>
  shared({ state: 'withheld_shared_computer', rootNow: true, ...over });
const click = async (element: HTMLElement) => {
  await act(async () => void fireEvent.click(element));
  await act(async () => undefined);
};
const checkAll = () =>
  within(cell()).getByRole('button', { name: 'Check all agents github-token' });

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
      within(cell()).getByText(
        'Every current agent can then use it, including one with root on the shared computer.',
      ),
    ).toBeVisible();
  });

  it('puts the own-computer button before Check all agents, and the cause line after both', async () => {
    await setup(answer([withheld()]), { give: jest.fn() });
    const own = within(cell()).getByRole('button', { name: /^Give @atlas its own computer/ });
    const all = checkAll();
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

  it('offers Check all agents only on a withheld shared line', async () => {
    await setup(answer([shared({ state: 'needs_window' })]), { give: jest.fn() });
    expect(within(cell()).queryByRole('button', { name: /Check all agents/ })).toBeNull();
  });

  it('still offers Check all agents, without the lead-in, when the app cannot open the Computer tab', async () => {
    await setup(answer([withheld()]));
    expect(checkAll()).toBeInTheDocument();
    expect(within(cell()).queryByText('Fix it one of two ways:')).toBeNull();
    expect(within(cell()).queryByRole('button', { name: /its own computer/ })).toBeNull();
  });
});

describe('Check all agents', () => {
  it('asks first, naming the cost, with focus on Cancel; Escape cancels and restores focus', async () => {
    const view = await setup(answer([withheld()]), { give: jest.fn() });
    await click(checkAll());
    const group = screen.getByRole('group', {
      name: 'Confirm checking all agents for github-token',
    });
    expect(
      within(group).getByText(
        'Let every current agent use github-token? That includes an agent with root on the shared computer. Agents you create later are not included.',
      ),
    ).toBeVisible();
    expect(within(group).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(view.secrets.updateRouting).not.toHaveBeenCalled();
    fireEvent.keyDown(within(group).getByRole('button', { name: 'Cancel' }), { key: 'Escape' });
    expect(screen.queryByRole('group', { name: /Confirm checking all agents/ })).toBeNull();
    expect(checkAll()).toHaveFocus();
  });

  it('on confirm saves only agentIds of every non-archived agent, says so and moves focus to Edit routing', async () => {
    const view = await setup(answer([withheld()]), { give: jest.fn() });
    view.secrets.body = answer([shared({ state: 'needs_window', agentIds: ['A1', 'A2'] })]);
    await click(checkAll());
    await click(
      within(screen.getByRole('group', { name: /Confirm checking all agents/ })).getByRole(
        'button',
        {
          name: 'Check all agents',
        },
      ),
    );
    // @cygnus is archived, so it is left out.
    expect(view.secrets.updateRouting).toHaveBeenCalledWith(SET.id, { agentIds: ['A1', 'A2'] });
    expect(view.secrets.updateRouting).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Every current agent can now use github-token.',
    );
    expect(screen.queryByRole('group', { name: /Confirm checking all agents/ })).toBeNull();
    expect(document.getElementById(`secret-${SET.id}-edit-routing`)).toHaveFocus();
  });

  it('shows the failure under the button, closes the question and leaves the secret alone', async () => {
    const view = await setup(answer([withheld()]), { give: jest.fn() });
    view.secrets.updateRouting.mockRejectedValue(new ApiError(409, 'conflict'));
    await click(checkAll());
    await click(
      within(screen.getByRole('group', { name: /Confirm checking all agents/ })).getByRole(
        'button',
        {
          name: 'Check all agents',
        },
      ),
    );
    expect(within(cell()).getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: /Confirm checking all agents/ })).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('');
    expect(checkAll()).toBeInTheDocument();
  });

  it('is not offered to other agents lists: unrelated secret rows keep their own button', async () => {
    await setup(answer([withheld({ agentIds: ['A1', 'A2'] })]), {
      give: jest.fn(),
      agents: [ATLAS, BOREALIS],
    });
    expect(within(cell()).getAllByRole('button', { name: /Check all agents/ })).toHaveLength(1);
    expect(
      within(cell()).getByRole('button', { name: /^Give an agent its own computer/ }),
    ).toBeInTheDocument();
  });

  it('omits Check all agents when no active agents are loaded so W8 never wipes agent ticks', async () => {
    await setup(answer([withheld()]), { give: jest.fn(), agents: [] });
    expect(within(cell()).queryByRole('button', { name: /Check all agents/ })).toBeNull();
  });
});
