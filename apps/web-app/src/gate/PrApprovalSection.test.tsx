import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import { fakeGate } from './gateTestKit';
import { PrApprovalSection } from './PrApprovalSection';

const ASK = 'Ask me every time';
const AUTO =
  'Do not ask when the checks and the review passed and the branch on the code host is that commit';

async function open(gate: ReturnType<typeof fakeGate>) {
  const stepUp = jest.fn().mockResolvedValue(undefined);
  const { container } = render(
    <PrApprovalSection gate={gate} stepUp={stepUp} onUnauthorized={jest.fn()} />,
  );
  await act(async () => undefined);
  return { stepUp, container };
}

const save = async () => {
  fireEvent.click(screen.getByRole('button', { name: /^(Save|Verify and save)$/ }));
  await act(async () => undefined);
};

describe('PrApprovalSection', () => {
  it('renders nothing when the deployment has not switched native development on', async () => {
    const { container } = await open(fakeGate('off'));
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the heading, the host sentence and the two sentences about merging and skip-all', async () => {
    const gate = fakeGate('off');
    gate.getPrApproval.mockResolvedValue({ open_pr: null, merge_pr: null });
    await open(gate);
    expect(screen.getByRole('heading', { name: 'Pull requests' })).toBeInTheDocument();
    expect(screen.getByText(/magnet reads it from the code host itself/)).toBeInTheDocument();
    expect(screen.getByText(/Merging a pull request always asks you/)).toBeInTheDocument();
    expect(screen.getByText(/never skipped by "skip all approvals"/)).toBeInTheDocument();
  });

  it('marks the unset value as the default and has radios for opening only', async () => {
    const gate = fakeGate('off');
    gate.getPrApproval.mockResolvedValue({ open_pr: null, merge_pr: null });
    await open(gate);
    const ask = screen.getByRole('radio', { name: ASK });
    expect(ask).toBeChecked();
    expect(ask).toHaveAccessibleDescription('Default');
    expect(screen.getByRole('radio', { name: AUTO })).not.toBeChecked();
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expect(screen.getByRole('group', { name: 'Opening a pull request' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: /merg/i })).toBeNull();
  });

  it('shows a saved choice selected and without the default note', async () => {
    const gate = fakeGate('off');
    gate.getPrApproval.mockResolvedValue({ open_pr: 'auto', merge_pr: null });
    await open(gate);
    expect(screen.getByRole('radio', { name: AUTO })).toBeChecked();
    expect(screen.getByRole('radio', { name: ASK })).not.toHaveAccessibleDescription('Default');
  });

  it('saves with one PUT that names open_pr only, never merge_pr', async () => {
    const gate = fakeGate('off');
    gate.getPrApproval.mockResolvedValue({ open_pr: 'auto', merge_pr: null });
    gate.putPrApproval.mockResolvedValue({ open_pr: 'ask', merge_pr: null });
    await open(gate);
    fireEvent.click(screen.getByRole('radio', { name: ASK }));
    await save();
    expect(gate.putPrApproval).toHaveBeenCalledTimes(1);
    expect(gate.putPrApproval).toHaveBeenCalledWith({ open_pr: 'ask' });
    expect(screen.getByRole('status')).toHaveTextContent('Saved.');
  });

  it('goes to the step-up without a skip-all mark when auto needs it', async () => {
    const gate = fakeGate('off');
    gate.getPrApproval.mockResolvedValue({ open_pr: null, merge_pr: null });
    gate.putPrApproval.mockRejectedValue(new ApiError(403, 'step_up_required'));
    const { stepUp } = await open(gate);
    fireEvent.click(screen.getByRole('radio', { name: AUTO }));
    await save();
    expect(stepUp).not.toHaveBeenCalled();
    await save();
    expect(gate.putPrApproval).toHaveBeenCalledTimes(1);
    expect(gate.putPrApproval).toHaveBeenCalledWith({ open_pr: 'auto' });
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(stepUp).toHaveBeenCalledWith({ approvalId: '', threadId: '', returnTo: 'settings' });
  });

  it('keeps the radios focusable and the group named for the keyboard', async () => {
    const gate = fakeGate('off');
    gate.getPrApproval.mockResolvedValue({ open_pr: null, merge_pr: null });
    await open(gate);
    const radios = screen.getAllByRole('radio');
    expect(radios.every((radio) => radio.getAttribute('type') === 'radio')).toBe(true);
    expect(new Set(radios.map((radio) => radio.getAttribute('name'))).size).toBe(1);
    radios[0]?.focus();
    expect(radios[0]).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  describe('the follow-up group', () => {
    const SWITCH = 'Follow it up: read the checks and review comments and fix what they ask for';

    async function openLoaded(dev = { follow_up: true, follow_up_days: 7 }) {
      const gate = fakeGate('off');
      gate.getPrApproval.mockResolvedValue({ open_pr: null, merge_pr: null });
      gate.getDevSettings.mockResolvedValue(dev);
      await open(gate);
      return gate;
    }

    it('shows the group after the open-PR choice and the merge sentence, from the saved values', async () => {
      await openLoaded({ follow_up: false, follow_up_days: 12 });
      const group = screen.getByRole('group', { name: 'After a pull request is opened' });
      expect(within(group).getByRole('switch', { name: SWITCH })).not.toBeChecked();
      expect(within(group).getByRole('spinbutton', { name: 'for how many days' })).toHaveValue(12);
      const opening = screen.getByRole('group', { name: 'Opening a pull request' });
      const merge = screen.getByText(/Merging a pull request always asks you/);
      expect(opening.compareDocumentPosition(group)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(merge.compareDocumentPosition(group)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });

    it('is not shown when the settings cannot be read, and the rest still is', async () => {
      const gate = fakeGate('off');
      gate.getPrApproval.mockResolvedValue({ open_pr: null, merge_pr: null });
      gate.getDevSettings.mockRejectedValue(new ApiError(404, 'not_found'));
      await open(gate);
      expect(screen.queryByRole('group', { name: 'After a pull request is opened' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    });

    it('saves the switch and the days as one body, after the approval', async () => {
      const gate = await openLoaded();
      fireEvent.click(screen.getByRole('switch', { name: SWITCH }));
      fireEvent.change(screen.getByRole('spinbutton', { name: 'for how many days' }), {
        target: { value: '30' },
      });
      await save();
      expect(gate.putPrApproval).toHaveBeenCalledWith({ open_pr: 'ask' });
      expect(gate.putDevSettings).toHaveBeenCalledTimes(1);
      expect(gate.putDevSettings).toHaveBeenCalledWith({ follow_up: false, follow_up_days: 30 });
      expect(screen.getByRole('status')).toHaveTextContent('Saved.');
    });

    it('sends nothing for the follow-up when it did not change', async () => {
      const gate = await openLoaded();
      await save();
      expect(gate.putDevSettings).not.toHaveBeenCalled();
    });

    it.each(['0', '31', '', '2.5'])('refuses %j in the field and disables Save', async (days) => {
      const gate = await openLoaded();
      fireEvent.change(screen.getByRole('spinbutton', { name: 'for how many days' }), {
        target: { value: days },
      });
      expect(screen.getByRole('alert')).toHaveTextContent('from 1 to 30');
      expect(screen.getByRole('spinbutton', { name: 'for how many days' })).toBeInvalid();
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      expect(gate.putDevSettings).not.toHaveBeenCalled();
    });

    it('accepts 1 and 30', async () => {
      await openLoaded();
      for (const days of ['1', '30']) {
        fireEvent.change(screen.getByRole('spinbutton', { name: 'for how many days' }), {
          target: { value: days },
        });
        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
      }
    });

    it('does not send the follow-up when saving the approval fails', async () => {
      const gate = await openLoaded();
      gate.putPrApproval.mockRejectedValue(new ApiError(403, 'step_up_required'));
      fireEvent.click(screen.getByRole('switch', { name: SWITCH }));
      await save();
      expect(gate.putDevSettings).not.toHaveBeenCalled();
    });
  });
});
