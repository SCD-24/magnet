import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import type { GateMode } from '../gateApi';
import { AgentSkipAllSection } from './AgentSkipAllSection';
import { AGENT, fakeGate, withGate } from './gateTestKit';

const LABEL = 'Skip all approvals for this agent';
const ACK =
  'I understand a web page or message could trick this agent into acting without asking me';
const TURN_ON = 'Turn on skip all for this agent';

async function show(gate: ReturnType<typeof fakeGate>, resumed = false) {
  const stepUp = jest.fn().mockResolvedValue(undefined);
  render(
    withGate(
      gate,
      <AgentSkipAllSection
        agentId={AGENT}
        stepUp={stepUp}
        onUnauthorized={jest.fn()}
        resumed={resumed}
      />,
    ),
  );
  await act(async () => undefined);
  return stepUp;
}

async function ask() {
  fireEvent.click(screen.getByRole('checkbox', { name: LABEL }));
  await act(async () => undefined);
}

const question = () => screen.queryByRole('group', { name: 'Skip all approvals for this agent?' });
const acknowledge = () => fireEvent.click(screen.getByRole('checkbox', { name: ACK }));

describe('turning agent skip-all on', () => {
  it('is off by default and asks before anything is sent', async () => {
    const gate = fakeGate('enforce');
    await show(gate);
    expect(screen.getByRole('checkbox', { name: LABEL })).not.toBeChecked();
    expect(question()).toBeNull();
    await ask();
    expect(question()).not.toBeNull();
    expect(screen.getByRole('checkbox', { name: LABEL })).not.toBeChecked();
    expect(gate.setAgentSkipAll).not.toHaveBeenCalled();
  });

  it('says it lifts the check after outside content, and lists the agent tools', async () => {
    await show(fakeGate('enforce'));
    await ask();
    const box = within(question() as HTMLElement);
    expect(box.getByText(/after it reads outside content/i)).toBeInTheDocument();
    expect(box.getByText(/act without asking you/i)).toBeInTheDocument();
    expect(box.getByText('Web fetch')).toBeInTheDocument();
    expect(box.getByText('CRM')).toBeInTheDocument();
  });

  it('does not list the outside-content check under what still asks', async () => {
    await show(fakeGate('enforce'));
    await ask();
    const still = within(screen.getByRole('list', { name: 'What still asks' }));
    expect(still.queryByText(/web content/i)).toBeNull();
    expect(still.getByText(/install_packages/)).toBeInTheDocument();
    expect(still.getByText(/desktop programs/i)).toBeInTheDocument();
    expect(still.getByText(/spend limits/i)).toBeInTheDocument();
    expect(still.getByText(/deny rules/i)).toBeInTheDocument();
    expect(still.getByText(/proactive mode/i)).toBeInTheDocument();
  });

  it('keeps the confirm button off until the risk is acknowledged', async () => {
    await show(fakeGate('enforce'));
    await ask();
    expect(screen.getByRole('button', { name: TURN_ON })).toBeDisabled();
    acknowledge();
    expect(screen.getByRole('button', { name: TURN_ON })).toBeEnabled();
  });

  it('turns on with a press, then reads the switches again', async () => {
    const gate = fakeGate('enforce');
    await show(gate);
    await ask();
    acknowledge();
    gate.status.mockClear();
    fireEvent.click(screen.getByRole('button', { name: TURN_ON }));
    await act(async () => undefined);
    expect(gate.setAgentSkipAll).toHaveBeenCalledWith(AGENT, true);
    expect(gate.status).toHaveBeenCalled();
  });

  it('goes through the step-up flow back to this agent when the Guard asks for it', async () => {
    const gate = fakeGate('enforce');
    gate.setAgentSkipAll.mockRejectedValue(
      new ApiError(403, 'step_up_required', 'step_up_required'),
    );
    const stepUp = await show(gate);
    await ask();
    acknowledge();
    fireEvent.click(screen.getByRole('button', { name: TURN_ON }));
    await act(async () => undefined);
    expect(screen.getByText("Confirm it's you to turn this on.")).toBeInTheDocument();
    expect(stepUp).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }));
    expect(stepUp).toHaveBeenCalledWith({ approvalId: '', agentId: AGENT, skipAllAgentId: AGENT });
  });

  it('comes back from the step-up with the question open, still needing both presses', async () => {
    const gate = fakeGate('enforce');
    await show(gate, true);
    expect(question()).not.toBeNull();
    expect(screen.getByText(/verified/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: TURN_ON })).toBeDisabled();
    expect(gate.setAgentSkipAll).not.toHaveBeenCalled();
  });

  it('cannot turn on when the tools cannot be read', async () => {
    const gate = fakeGate('enforce');
    gate.outbound.mockRejectedValue(new Error('down'));
    await show(gate);
    await ask();
    acknowledge();
    expect(screen.getByRole('button', { name: TURN_ON })).toBeDisabled();
    expect(screen.getByText(/could not read/i)).toBeInTheDocument();
  });

  it('Escape closes the question and sends nothing', async () => {
    const gate = fakeGate('enforce');
    await show(gate);
    await ask();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Escape' });
    expect(question()).toBeNull();
    expect(gate.setAgentSkipAll).not.toHaveBeenCalled();
  });
});

describe('turning agent skip-all off', () => {
  it('needs no acknowledgement and no step-up', async () => {
    const gate = fakeGate('enforce', false, [], [AGENT]);
    const stepUp = await show(gate);
    const toggle = screen.getByRole('checkbox', { name: LABEL });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await act(async () => undefined);
    expect(question()).toBeNull();
    expect(gate.setAgentSkipAll).toHaveBeenCalledWith(AGENT, false);
    expect(stepUp).not.toHaveBeenCalled();
  });
});

describe('outside enforce mode', () => {
  it.each<GateMode>(['shadow', 'off'])('is hidden in %s', async (mode) => {
    await show(fakeGate(mode, false, [], [AGENT]));
    expect(screen.queryByRole('checkbox', { name: LABEL })).toBeNull();
  });
});
