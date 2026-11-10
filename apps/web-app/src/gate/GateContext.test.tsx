import { act, fireEvent, render, screen } from '@testing-library/react';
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

/** A button that shows whether the gate has loaded, and reads it again when clicked. */
function ShowLoaded() {
  const { loaded, reload } = useGate();
  return <button type="button" onClick={() => void reload()}>{`loaded ${String(loaded)}`}</button>;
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

async function loadedShown(gate: Parameters<typeof withGate>[0]) {
  render(withGate(gate, <ShowLoaded />));
  await act(async () => undefined);
  return screen.getByRole('button').textContent;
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

describe('whether the gate has loaded', () => {
  it('is false before the read resolves', async () => {
    render(withGate(fakeGate('enforce', true), <ShowLoaded />));
    expect(screen.getByRole('button').textContent).toBe('loaded false');
    await act(async () => undefined);
  });

  it('is true after a successful read, a real off answer included', async () => {
    expect(await loadedShown(fakeGate('off'))).toBe('loaded true');
  });

  it('is true after a successful read of an enforcing gate', async () => {
    expect(await loadedShown(fakeGate('enforce', true))).toBe('loaded true');
  });

  it('is false when the read fails', async () => {
    const gate = fakeGate('enforce', true);
    gate.status.mockRejectedValue(new Error('down'));
    expect(await loadedShown(gate)).toBe('loaded false');
  });

  it('is false with no client', async () => {
    expect(await loadedShown(undefined)).toBe('loaded false');
  });

  it('is false again when a reload fails after a good load', async () => {
    const gate = fakeGate('enforce', true);
    expect(await loadedShown(gate)).toBe('loaded true');
    gate.status.mockRejectedValue(new Error('down'));
    fireEvent.click(screen.getByRole('button'));
    await act(async () => undefined);
    expect(screen.getByRole('button').textContent).toBe('loaded false');
  });
});
