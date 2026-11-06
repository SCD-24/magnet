import { act, render, screen } from '@testing-library/react';
import { useGate } from './GateContext';
import { fakeGate, withGate } from './gateTestKit';

function Show() {
  const { status } = useGate();
  return <p>{`${status.mode} ${String(status.skipAll)}`}</p>;
}

function ShowSkipAll() {
  const { status } = useGate();
  return <p>{`skip-all ${status.skipAllAgentIds.join(',') || 'none'}`}</p>;
}

async function shown(gate: Parameters<typeof withGate>[0]) {
  render(withGate(gate, <Show />));
  await act(async () => undefined);
  return screen.getByText(/^(off|shadow|enforce) /).textContent;
}

async function skipAllShown(gate: Parameters<typeof withGate>[0]) {
  render(withGate(gate, <ShowSkipAll />));
  await act(async () => undefined);
  return screen.getByText(/^skip-all /).textContent;
}

describe('the gate mode the web app knows', () => {
  it('is what the Guard says', async () => {
    expect(await shown(fakeGate('enforce', true))).toBe('enforce true');
  });

  it('is off when the call fails', async () => {
    const gate = fakeGate('enforce', true);
    gate.status.mockRejectedValue(new Error('down'));
    expect(await shown(gate)).toBe('off false');
  });

  it('is off for a mode it does not know, and what it carries is dropped', async () => {
    const gate = fakeGate('enforce', true);
    gate.status.mockResolvedValue({ mode: 'later', skipAll: true, overrideAgentIds: ['A'] });
    expect(await shown(gate)).toBe('off false');
  });

  it('is off with no client, and off with no provider at all', async () => {
    expect(await shown(undefined)).toBe('off false');
    render(<Show />);
    expect(screen.getAllByText('off false')).toHaveLength(2);
  });

  it('lists no agent with skip-all on when the server sends no list', async () => {
    const gate = fakeGate('enforce', true);
    gate.status.mockResolvedValue({ mode: 'enforce', skipAll: true, overrideAgentIds: [] });
    expect(await skipAllShown(gate)).toBe('skip-all none');
  });

  it('lists the agents with skip-all on that the server sends', async () => {
    expect(await skipAllShown(fakeGate('enforce', false, [], ['A', 'B']))).toBe('skip-all A,B');
  });
});
