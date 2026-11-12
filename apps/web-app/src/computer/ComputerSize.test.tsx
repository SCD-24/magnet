import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComputerSettings, ComputerSettingsSaved } from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';
import { savedFixture, settingsFixture } from './computerFixtures';
import { ComputerPlacement } from './ComputerPlacement';

const SETTLE_TICKS = 6;
const OWN = { isolated: true, version: 2 };

function setup(first: ComputerSettings) {
  const getComputerSettings = jest.fn(async () => first);
  const putComputerSettings = jest.fn<Promise<ComputerSettingsSaved>, [string, unknown]>();
  const api = {
    getComputerSettings,
    putComputerSettings,
    getComputerStatus: jest.fn(async () => ({ state: 'asleep', eta_seconds: 0, lock_version: 0 })),
  } as unknown as ComputerApi;
  render(
    <ComputerPlacement
      api={api}
      agentId="a1"
      handle="@bot"
      active
      status={null}
      refreshStatus={jest.fn()}
      onUnauthorized={jest.fn()}
    />,
  );
  return { putComputerSettings };
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < SETTLE_TICKS; tick += 1) await Promise.resolve();
  });
}

const cpu = () => screen.getByLabelText('CPU (vCPUs)');
const memory = () => screen.getByLabelText('Memory (MiB)');
const disk = () => screen.getByLabelText('Disk (GiB)');
const typeInto = (input: HTMLElement, value: string) =>
  fireEvent.change(input, { target: { value } });

describe('ComputerSize', () => {
  it('is hidden under Shared computer and shown under Its own computer', async () => {
    setup(settingsFixture());
    await settle();
    expect(screen.queryByLabelText('CPU (vCPUs)')).not.toBeInTheDocument();
    expect(screen.queryByText(/Disk can only grow/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Its own computer' }));
    expect(cpu()).toBeInTheDocument();
    expect(
      screen.getByText(/Changes apply when the computer restarts\. Disk can only grow\./),
    ).toBeInTheDocument();
  });

  it('gives each input a label, its range and an empty default', async () => {
    setup(settingsFixture(OWN));
    await settle();
    expect(cpu()).toHaveAttribute('min', '2');
    expect(cpu()).toHaveAttribute('max', '8');
    expect(cpu()).toHaveValue(null);
    expect(cpu()).toHaveAccessibleDescription('From 2 to 8 vCPUs. Leave empty for the default.');
    expect(memory()).toHaveAccessibleDescription(
      'From 2048 to 16384 MiB. Leave empty for the default.',
    );
    expect(disk()).toHaveAttribute('max', '100');
  });

  it('takes the stored disk as the smallest disk', async () => {
    setup(settingsFixture({ ...OWN, workspace_gib: 20 }));
    await settle();
    expect(disk()).toHaveAttribute('min', '20');
    expect(disk()).toHaveValue(20);
  });

  it('blocks Save and explains an out-of-range value, then allows a fixed one', async () => {
    const { putComputerSettings } = setup(settingsFixture(OWN));
    await settle();
    typeInto(cpu(), '99');
    expect(cpu()).toBeInvalid();
    expect(cpu()).toHaveAccessibleDescription(/CPU must be a whole number from 2 to 8 vCPUs\./);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.submit(screen.getByTestId('placement-form'));
    expect(putComputerSettings).not.toHaveBeenCalled();
    typeInto(cpu(), '4');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('lets a stored value above a lowered cap stand while another field changes', async () => {
    const { putComputerSettings } = setup(settingsFixture({ ...OWN, vcpus: 16 }));
    putComputerSettings.mockResolvedValue(savedFixture({ ...OWN, vcpus: 16, version: 3 }));
    await settle();
    fireEvent.click(screen.getByRole('checkbox', { name: /Can use Shared files/ }));
    expect(cpu()).toBeValid();
    expect(cpu()).toHaveAccessibleDescription('From 2 to 8 vCPUs. Leave empty for the default.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    fireEvent.submit(screen.getByTestId('placement-form'));
    expect(putComputerSettings).toHaveBeenCalledWith('a1', expect.objectContaining({ vcpus: 16 }));
    await settle();
    typeInto(cpu(), '12');
    expect(cpu()).toBeInvalid();
  });

  it('saves the typed size and null for an empty field', async () => {
    const { putComputerSettings } = setup(settingsFixture(OWN));
    await settle();
    putComputerSettings.mockResolvedValueOnce(savedFixture({ ...OWN, version: 3, vcpus: 4 }));
    typeInto(cpu(), '4');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(putComputerSettings).toHaveBeenCalledWith('a1', {
      isolated: true,
      shared_enabled: false,
      root_enabled: false,
      expected_version: 2,
      vcpus: 4,
      mem_mib: null,
      workspace_gib: null,
    });
  });

  it('shows the running size and the size after a restart', async () => {
    setup(
      settingsFixture({
        ...{ ...OWN, vcpus: 4, agents_on_vm: 1 },
        ...{ booted_vcpus: 2, booted_mem_mib: 2048, booted_workspace_gib: 10 },
      }),
    );
    await settle();
    expect(screen.getByText('Now: 2 vCPUs, 2048 MiB, 10 GiB')).toBeInTheDocument();
    expect(screen.getByText('After restart: 4 vCPUs, 2048 MiB, 10 GiB')).toBeInTheDocument();
  });

  it('shows no after-restart line when the running size is the stored one', async () => {
    setup(
      settingsFixture({
        ...OWN,
        ...{ booted_vcpus: 2, booted_mem_mib: 2048, booted_workspace_gib: 10 },
      }),
    );
    await settle();
    expect(screen.getByText('Now: 2 vCPUs, 2048 MiB, 10 GiB')).toBeInTheDocument();
    expect(screen.queryByText(/After restart/)).not.toBeInTheDocument();
  });

  it('announces why a stored size did not apply', async () => {
    setup(settingsFixture({ ...OWN, vcpus: 8, size_failure_reason: 'host_memory_insufficient' }));
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent(/too little free memory/);
  });

  it('answers a server size refusal in plain words, not as a retryable failure', async () => {
    const { putComputerSettings } = setup(settingsFixture(OWN));
    await settle();
    putComputerSettings.mockRejectedValueOnce(
      new ApiError(400, 'validation', 'workspace_cannot_shrink', {}),
    );
    typeInto(memory(), '4096');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('The disk can only grow.');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('can be filled and saved with the keyboard alone', async () => {
    const { putComputerSettings } = setup(settingsFixture(OWN));
    await settle();
    putComputerSettings.mockResolvedValueOnce(savedFixture({ ...OWN, version: 3, mem_mib: 4096 }));
    memory().focus();
    expect(memory()).toHaveFocus();
    typeInto(memory(), '4096');
    fireEvent.submit(screen.getByTestId('placement-form'));
    await settle();
    expect(putComputerSettings).toHaveBeenCalledTimes(1);
  });

  it('fills the inputs from Dev and Standard without saving', async () => {
    const { putComputerSettings } = setup(settingsFixture(OWN));
    await settle();
    const dev = screen.getByRole('button', { name: 'Dev' });
    expect(dev).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(dev);
    expect([cpu(), memory(), disk()].map((input) => (input as HTMLInputElement).value)).toEqual([
      '4',
      '8192',
      '40',
    ]);
    expect(dev).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Standard' }));
    expect([cpu(), memory(), disk()].map((input) => (input as HTMLInputElement).value)).toEqual([
      '2',
      '2048',
      '10',
    ]);
    expect(screen.getByRole('group', { name: 'Size presets' })).toBeInTheDocument();
    expect(putComputerSettings).not.toHaveBeenCalled();
  });

  it('clamps Dev to the limits and keeps the stored disk', async () => {
    setup(settingsFixture({ ...OWN, workspace_gib: 60, max_vcpus: 3, max_mem_mib: 4096 }));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Dev' }));
    expect(cpu()).toHaveValue(3);
    expect(memory()).toHaveValue(4096);
    expect(disk()).toHaveValue(60);
    fireEvent.click(screen.getByRole('button', { name: 'Standard' }));
    expect(disk()).toHaveValue(60);
  });
});
