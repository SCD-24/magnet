import { act, fireEvent, render, screen } from '@testing-library/react';
import type { GateMode } from '../gateApi';
import { AGENT, fakeGate, OTHER_AGENT, withGate } from './gateTestKit';
import { ReachOutsideSection } from './ReachOutsideSection';

const LABEL = 'May act on web content without asking';

async function show(gate: ReturnType<typeof fakeGate>, agentId = AGENT) {
  const section = (
    <ReachOutsideSection agentId={agentId} stepUp={jest.fn()} onUnauthorized={jest.fn()} />
  );
  render(withGate(gate, section));
  await act(async () => undefined);
  return gate;
}

const section = () => screen.queryByRole('heading', { name: 'Can reach outside' });

describe('Can reach outside', () => {
  it('shows the toggle and its tools for an agent with outbound tools', async () => {
    await show(fakeGate('enforce'));
    expect(section()).not.toBeNull();
    expect(screen.getByRole('checkbox', { name: LABEL })).not.toBeChecked();
    expect(screen.getByText('Web search')).toBeInTheDocument();
  });

  it('says other approvals still apply', async () => {
    await show(fakeGate('enforce'));
    const toggle = screen.getByRole('checkbox', { name: LABEL });
    expect(toggle).toHaveAccessibleDescription(/other approvals still apply/i);
  });

  it('is hidden for an agent with no outbound tools', async () => {
    await show(fakeGate('enforce'), OTHER_AGENT);
    expect(section()).toBeNull();
  });

  it('is hidden when the list cannot be read', async () => {
    const gate = fakeGate('enforce');
    gate.outbound.mockRejectedValue(new Error('down'));
    await show(gate);
    expect(section()).toBeNull();
  });

  it.each<GateMode>(['off', 'shadow'])('is absent in %s and reads nothing', async (mode) => {
    const gate = await show(fakeGate(mode));
    expect(section()).toBeNull();
    expect(gate.outbound).not.toHaveBeenCalled();
  });

  it('reads the stored switch, writes a change and reads the switches again', async () => {
    const gate = fakeGate('enforce', false, [AGENT]);
    await show(gate);
    const toggle = screen.getByRole('checkbox', { name: LABEL });
    expect(toggle).toBeChecked();
    gate.status.mockClear();
    gate.setOverride.mockResolvedValue({ enabled: false });
    fireEvent.click(toggle);
    await act(async () => undefined);
    expect(gate.setOverride).toHaveBeenCalledWith(AGENT, false);
    expect(gate.status).toHaveBeenCalled();
  });
});
