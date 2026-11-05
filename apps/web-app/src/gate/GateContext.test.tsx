import { act, render, screen } from '@testing-library/react';
import { useGate } from './GateContext';
import { fakeGate, withGate } from './gateTestKit';

function Show() {
  const { status } = useGate();
  return <p>{`${status.mode} ${String(status.skipAll)}`}</p>;
}

async function shown(gate: Parameters<typeof withGate>[0]) {
  render(withGate(gate, <Show />));
  await act(async () => undefined);
  return screen.getByText(/^(off|shadow|enforce) /).textContent;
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
});
