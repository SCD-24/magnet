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

  it('says what still asks', async () => {
    await open(fakeGate('enforce'));
    await ask();
    const still = within(screen.getByRole('list', { name: 'What still asks' }));
    expect(still.getByText(/install_packages/)).toBeInTheDocument();
    expect(still.getByText(/always-ask rules/i)).toBeInTheDocument();
    expect(still.getByText(/spend limits/i)).toBeInTheDocument();
    expect(still.getByText(/grant-level approve/i)).toBeInTheDocument();
    expect(
      still.getByText(/writes based on web content to sites that are not allowed/i),
    ).toBeInTheDocument();
  });

  it('turns on, then reads the switches again', async () => {
    const gate = fakeGate('enforce');
    await open(gate);
    await ask();
    gate.status.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Turn on skip all' }));
    await act(async () => undefined);
    expect(gate.setSkipAll).toHaveBeenCalledWith(true);
    expect(gate.status).toHaveBeenCalled();
  });

  it('goes through the step-up flow when the Guard asks for it', async () => {
    const gate = fakeGate('enforce');
    gate.setSkipAll.mockRejectedValue(new ApiError(403, 'step_up_required', 'step_up_required'));
    const stepUp = await open(gate);
    await ask();
    fireEvent.click(screen.getByRole('button', { name: 'Turn on skip all' }));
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
    expect(gate.setSkipAll).not.toHaveBeenCalled();
  });

  it('cannot turn on when the list cannot be read', async () => {
    const gate = fakeGate('enforce');
    gate.outbound.mockRejectedValue(new Error('down'));
    await open(gate);
    await ask();
    expect(screen.getByRole('button', { name: 'Turn on skip all' })).toBeDisabled();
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
