import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import { fakeGate, withGate } from './gateTestKit';
import { SkipAllSection } from './SkipAllSection';

async function open(gate: ReturnType<typeof fakeGate>, resumed = false) {
  const stepUp = jest.fn().mockResolvedValue(undefined);
  render(
    withGate(gate, <SkipAllSection stepUp={stepUp} onUnauthorized={jest.fn()} resumed={resumed} />),
  );
  await act(async () => undefined);
  return stepUp;
}

async function ask() {
  fireEvent.click(screen.getByRole('button', { name: 'Turn on…' }));
  await act(async () => undefined);
}

const ACK = 'I understand a web page or message could trick an agent into acting without asking me';
const TURN_ON = 'Turn on skip all';
const acknowledge = () => fireEvent.click(screen.getByRole('checkbox', { name: ACK }));
const confirm = () => screen.getByRole('group', { name: 'Turn on skip all approvals?' });

describe('turning skip-all on', () => {
  it('lists every outbound tool and connector per agent before anything is sent', async () => {
    const gate = fakeGate('enforce');
    await open(gate);
    await ask();
    const box = within(confirm());
    expect(box.getByRole('heading', { name: '@ada' })).toBeInTheDocument();
    expect(box.getByText('Web fetch')).toBeInTheDocument();
    expect(box.getByText('Web search')).toBeInTheDocument();
    expect(box.getByText('CRM')).toBeInTheDocument();
    expect(box.getByText('Connector')).toBeInTheDocument();
    expect(box.getByText(/any site/i)).toBeInTheDocument();
    expect(gate.setSkipAll).not.toHaveBeenCalled();
  });

  it('says what stops asking and what still blocks, with no still-asks list', async () => {
    await open(fakeGate('enforce'));
    await ask();
    const lifted = within(screen.getByRole('list', { name: 'What stops asking' }));
    expect(lifted.getByText(/packages and programs/i)).toBeInTheDocument();
    expect(lifted.getByText(/root commands/i)).toBeInTheDocument();
    expect(lifted.getByText(/irreversible connector calls/i)).toBeInTheDocument();
    expect(lifted.getByText(/spend money/i)).toBeInTheDocument();
    expect(lifted.getByText(/after reading outside content/i)).toBeInTheDocument();
    const blocks = within(screen.getByRole('list', { name: 'What still stops an agent' }));
    expect(blocks.getByText(/deny rules/i)).toBeInTheDocument();
    expect(blocks.getByText(/spend caps/i)).toBeInTheDocument();
    expect(blocks.getByText(/read-only tasks/i)).toBeInTheDocument();
    expect(blocks.getByText(/judge block/i)).toBeInTheDocument();
    expect(blocks.getByText(/unattended runs/i)).toBeInTheDocument();
    expect(screen.getByText(/act without asking you/i)).toBeInTheDocument();
    expect(screen.queryByText(/still ask/i)).toBeNull();
  });

  it('keeps the confirm button off until the risk is acknowledged', async () => {
    const gate = fakeGate('enforce');
    await open(gate);
    await ask();
    expect(screen.getByRole('button', { name: TURN_ON })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: TURN_ON }));
    expect(gate.setSkipAll).not.toHaveBeenCalled();
    acknowledge();
    expect(screen.getByRole('button', { name: TURN_ON })).toBeEnabled();
  });

  it('turns on, then reads the switches again', async () => {
    const gate = fakeGate('enforce');
    await open(gate);
    await ask();
    acknowledge();
    gate.status.mockClear();
    fireEvent.click(screen.getByRole('button', { name: TURN_ON }));
    await act(async () => undefined);
    expect(gate.setSkipAll).toHaveBeenCalledWith(true);
    expect(gate.status).toHaveBeenCalled();
  });

  it('goes through the step-up flow when the Guard asks for it', async () => {
    const gate = fakeGate('enforce');
    gate.setSkipAll.mockRejectedValue(new ApiError(403, 'step_up_required', 'step_up_required'));
    const stepUp = await open(gate);
    await ask();
    acknowledge();
    fireEvent.click(screen.getByRole('button', { name: TURN_ON }));
    await act(async () => undefined);
    expect(stepUp).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }));
    expect(stepUp).toHaveBeenCalledWith({
      approvalId: '',
      threadId: '',
      returnTo: 'settings',
      skipAll: true,
    });
  });

  it('comes back from the step-up with the list open, still needing a press', async () => {
    const gate = fakeGate('enforce');
    await open(gate, true);
    expect(within(confirm()).getByText('Web search')).toBeInTheDocument();
    expect(screen.getByText(/verified/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: TURN_ON })).toBeDisabled();
    expect(gate.setSkipAll).not.toHaveBeenCalled();
  });

  it('cannot turn on when the list cannot be read', async () => {
    const gate = fakeGate('enforce');
    gate.outbound.mockRejectedValue(new Error('down'));
    await open(gate);
    await ask();
    acknowledge();
    expect(screen.getByRole('button', { name: TURN_ON })).toBeDisabled();
    expect(within(confirm()).getByText(/could not read/i)).toBeInTheDocument();
  });

  it('moves focus into the question, and Escape closes it and sends nothing', async () => {
    const gate = fakeGate('enforce');
    await open(gate);
    await ask();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Turn on skip all approvals?' })).toBeNull();
    expect(gate.setSkipAll).not.toHaveBeenCalled();
  });
});

describe('turning skip-all off', () => {
  it('needs no confirmation and no step-up', async () => {
    const gate = fakeGate('enforce', true);
    const stepUp = await open(gate);
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    await act(async () => undefined);
    expect(gate.setSkipAll).toHaveBeenCalledWith(false);
    expect(stepUp).not.toHaveBeenCalled();
  });
});

describe('the pull-request question in the dialog', () => {
  const QUESTION = 'One thing is never skipped: pull requests';
  const ASK_ALWAYS = 'Ask me every time';
  const AUTO_OPTION =
    'Do not ask when the checks and the review passed and the branch on the code host is that commit';
  const unset = () => {
    const gate = fakeGate('enforce');
    gate.getPrApproval.mockResolvedValue({ open_pr: null, merge_pr: null });
    return gate;
  };
  const turnOn = async () => {
    acknowledge();
    fireEvent.click(screen.getByRole('button', { name: TURN_ON }));
    await act(async () => undefined);
  };

  it('asks while unset, preselected, and saves the choice before skip-all turns on', async () => {
    const gate = unset();
    const order: string[] = [];
    gate.putPrApproval.mockImplementation(() => {
      order.push('put');
      return Promise.resolve({ open_pr: 'ask', merge_pr: null });
    });
    gate.setSkipAll.mockImplementation(() => {
      order.push('skip');
      return Promise.resolve({ enabled: true });
    });
    await open(gate);
    await ask();
    expect(screen.getByRole('heading', { name: QUESTION })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: ASK_ALWAYS })).toBeChecked();
    expect(screen.getByText('Pull requests follow your choice above')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: AUTO_OPTION }));
    await turnOn();
    expect(gate.putPrApproval).toHaveBeenCalledWith({ open_pr: 'auto' });
    expect(order).toEqual(['put', 'skip']);
  });

  it('leaves skip-all off and shows the error when the PUT fails', async () => {
    const gate = unset();
    gate.putPrApproval.mockRejectedValue(new ApiError(400, 'validation', 'invalid_body'));
    await open(gate);
    await ask();
    await turnOn();
    expect(gate.setSkipAll).not.toHaveBeenCalled();
    expect(screen.getByText(/was not accepted/i)).toBeInTheDocument();
  });

  it('follows the step-up path when the PUT asks for it', async () => {
    const gate = unset();
    gate.putPrApproval.mockRejectedValue(new ApiError(403, 'step_up_required'));
    const stepUp = await open(gate);
    await ask();
    await turnOn();
    expect(gate.setSkipAll).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }));
    expect(stepUp).toHaveBeenCalledWith({
      approvalId: '',
      threadId: '',
      returnTo: 'settings',
      skipAll: true,
    });
  });

  it('shows no question when the choice is already set', async () => {
    const gate = fakeGate('enforce');
    gate.getPrApproval.mockResolvedValue({ open_pr: 'auto', merge_pr: null });
    await open(gate);
    await ask();
    expect(screen.queryByRole('heading', { name: QUESTION })).toBeNull();
    expect(screen.queryByText('Pull requests follow your choice above')).toBeNull();
    await turnOn();
    expect(gate.putPrApproval).not.toHaveBeenCalled();
    expect(gate.setSkipAll).toHaveBeenCalledWith(true);
  });

  it('is exactly as before when the read answers 404', async () => {
    const gate = fakeGate('enforce');
    await open(gate);
    await ask();
    expect(screen.queryByRole('heading', { name: QUESTION })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    await turnOn();
    expect(gate.putPrApproval).not.toHaveBeenCalled();
    expect(gate.setSkipAll).toHaveBeenCalledWith(true);
  });
});
