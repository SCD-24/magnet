import { act, fireEvent, render, screen } from '@testing-library/react';
import type {
  ComputerSettings,
  ComputerSettingsSaved,
  ComputerStatus,
  ComputerViewState,
} from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';
import { settingsFixture } from './computerFixtures';
import { ComputerPlacement, type ComputerPlacementProps } from './ComputerPlacement';

const settings = settingsFixture;

function saved(over: Partial<ComputerSettings> = {}): ComputerSettingsSaved {
  return { ...settings(over), applies_on_next_wake: true };
}

function status(): ComputerStatus {
  return { state: 'asleep', eta_seconds: 0, lock_version: 0 };
}

function setup(first: ComputerSettings = settings(), props: Partial<ComputerPlacementProps> = {}) {
  const getComputerSettings = jest.fn<Promise<ComputerSettings>, [string]>(async () => first);
  const putComputerSettings = jest.fn<Promise<ComputerSettingsSaved>, [string, unknown]>();
  const getComputerStatus = jest.fn<Promise<ComputerStatus>, [string]>(async () => status());
  const api = {
    getComputerSettings,
    putComputerSettings,
    getComputerStatus,
  } as unknown as ComputerApi;
  const onUnauthorized = jest.fn();
  const view = (over: Partial<ComputerPlacementProps> = {}) => (
    <ComputerPlacement
      api={api}
      agentId="a1"
      handle="@bot"
      active
      status={null}
      refreshStatus={jest.fn()}
      onUnauthorized={onUnauthorized}
      {...props}
      {...over}
    />
  );
  const out = render(view());
  return {
    ...out,
    view,
    getComputerSettings,
    putComputerSettings,
    getComputerStatus,
    onUnauthorized,
  };
}

const SETTLE_TICKS = 6;

async function settle(): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < SETTLE_TICKS; tick += 1) await Promise.resolve();
  });
}

const shared = () => screen.getByRole('radio', { name: 'Shared computer' });
const own = () => screen.getByRole('radio', { name: 'Its own computer' });
const files = () => screen.getByRole('checkbox', { name: 'Can use Shared files' });
const saveButton = () => screen.getByRole('button', { name: /^Sav/ });

describe('ComputerPlacement', () => {
  it('reads the settings once and shows the default as Shared computer with no Save button', async () => {
    const { getComputerSettings } = setup();
    expect(screen.getByRole('status')).toHaveTextContent('Loading computer settings…');
    await settle();
    expect(getComputerSettings).toHaveBeenCalledTimes(1);
    expect(getComputerSettings).toHaveBeenCalledWith('a1');
    expect(shared()).toBeChecked();
    expect(own()).not.toBeChecked();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Sav/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Changes apply the next time/)).not.toBeInTheDocument();
  });

  it('names the group after the agent and describes each choice', async () => {
    setup();
    await settle();
    expect(screen.getByRole('group', { name: "Where @bot's computer runs" })).toBeInTheDocument();
    expect(shared()).toHaveAttribute('name', 'computer-placement-a1');
    expect(shared()).toHaveAttribute('name', own().getAttribute('name'));
    expect(shared()).toHaveAccessibleDescription(
      'Runs on your computer next to your other agents, on its own desktop and browser. Can use Shared files.',
    );
    expect(own()).toHaveAccessibleDescription(
      'A separate computer for sensitive work. Wakes on its own, so starting can take a little longer.',
    );
  });

  it('does not load until the tab is active and loads once per agent', async () => {
    const { rerender, view, getComputerSettings } = setup(settings(), { active: false });
    await settle();
    expect(getComputerSettings).not.toHaveBeenCalled();
    rerender(view({ active: true }));
    await settle();
    expect(getComputerSettings).toHaveBeenCalledTimes(1);
    expect(shared()).toBeChecked();
  });

  it('shows the saved choice and keeps the checkbox from the saved settings', async () => {
    setup(settings({ isolated: true, shared_enabled: true, version: 2 }));
    await settle();
    expect(own()).toBeChecked();
    expect(files()).toBeChecked();
    expect(files()).toHaveAccessibleDescription(
      'Lets @bot read and add files in your Shared folder.',
    );
  });

  it('shows the checkbox unchecked by default and hides it, keeping its value, under Shared computer', async () => {
    setup();
    await settle();
    fireEvent.click(own());
    expect(files()).not.toBeChecked();
    fireEvent.click(files());
    expect(files()).toBeChecked();
    fireEvent.click(shared());
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    fireEvent.click(own());
    expect(files()).toBeChecked();
  });

  it('offers Save and Cancel only while something changed', async () => {
    setup();
    await settle();
    fireEvent.click(own());
    expect(saveButton()).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveAttribute('type', 'button');
    expect(saveButton()).toHaveAttribute('type', 'submit');
    fireEvent.click(shared());
    expect(screen.queryByRole('button', { name: /^Sav/ })).not.toBeInTheDocument();
  });

  it('restores the loaded values on Cancel and hides Save and Cancel', async () => {
    setup(settings({ isolated: false, shared_enabled: false }));
    await settle();
    fireEvent.click(own());
    fireEvent.click(files());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(shared()).toBeChecked();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Sav/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(shared()).toHaveFocus();
    fireEvent.click(own());
    expect(files()).not.toBeChecked();
  });

  it('saves exactly both fields with the version it saw and rolls the version forward', async () => {
    const { putComputerSettings } = setup(settings({ version: 3 }));
    await settle();
    putComputerSettings.mockResolvedValueOnce(
      saved({ isolated: true, shared_enabled: true, version: 4 }),
    );
    fireEvent.click(own());
    fireEvent.click(files());
    fireEvent.click(saveButton());
    const busy = screen.getByRole('button', { name: 'Saving…' });
    expect(busy).toBeDisabled();
    expect(own()).toBeDisabled();
    expect(files()).toBeDisabled();
    await settle();
    expect(putComputerSettings).toHaveBeenCalledWith('a1', {
      isolated: true,
      shared_enabled: true,
      root_enabled: false,
      expected_version: 3,
      vcpus: null,
      mem_mib: null,
      workspace_gib: null,
    });
    expect(screen.queryByRole('button', { name: /^Sav/ })).not.toBeInTheDocument();
    expect(own()).toBeEnabled();
    expect(own()).toHaveFocus();

    putComputerSettings.mockResolvedValueOnce(saved({ isolated: false, version: 5 }));
    fireEvent.click(shared());
    fireEvent.click(saveButton());
    await settle();
    expect(putComputerSettings).toHaveBeenLastCalledWith('a1', {
      isolated: false,
      shared_enabled: true,
      root_enabled: false,
      expected_version: 4,
      vcpus: null,
      mem_mib: null,
      workspace_gib: null,
    });
  });

  it('sends both fields even when only the placement changed', async () => {
    const { putComputerSettings } = setup(settings({ isolated: true, shared_enabled: true }));
    await settle();
    putComputerSettings.mockResolvedValueOnce(saved({ isolated: false, shared_enabled: true }));
    fireEvent.click(shared());
    fireEvent.click(saveButton());
    await settle();
    expect(putComputerSettings.mock.calls[0]?.[1]).toEqual({
      isolated: false,
      shared_enabled: true,
      root_enabled: false,
      expected_version: 0,
      vcpus: null,
      mem_mib: null,
      workspace_gib: null,
    });
  });

  it('offers the Allow root switch for shared and isolated placement and saves it', async () => {
    const { putComputerSettings } = setup();
    await settle();
    const root = () => screen.getByRole('switch', { name: 'Allow root' });
    expect(root()).not.toBeChecked();
    fireEvent.click(own());
    expect(root()).toBeInTheDocument();
    fireEvent.click(shared());
    putComputerSettings.mockResolvedValueOnce(saved({ root_enabled: true, version: 1 }));
    fireEvent.click(root());
    fireEvent.click(screen.getByRole('button', { name: 'Allow root' }));
    expect(root()).toBeChecked();
    expect(putComputerSettings).not.toHaveBeenCalled();
    fireEvent.click(saveButton());
    await settle();
    expect(putComputerSettings.mock.calls[0]?.[1]).toMatchObject({ root_enabled: true });
  });

  it('submits on Enter only while there is something to save', async () => {
    const { putComputerSettings } = setup();
    await settle();
    fireEvent.submit(screen.getByTestId('placement-form'));
    expect(putComputerSettings).not.toHaveBeenCalled();
  });

  it.each<[ComputerViewState | undefined, string]>([
    ['agent', "Saved. Applies the next time @bot's computer wakes up."],
    ['user', "Saved. Applies the next time @bot's computer wakes up."],
    ['waking', "Saved. Applies the next time @bot's computer wakes up."],
    ['asleep', 'Saved.'],
    ['offline', 'Saved.'],
    [undefined, 'Saved.'],
  ])('says %s computers: "%s"', async (computerState, text) => {
    const { putComputerSettings } = setup(settings(), { computerState });
    await settle();
    putComputerSettings.mockResolvedValueOnce(saved({ isolated: true, version: 1 }));
    fireEvent.click(own());
    fireEvent.click(saveButton());
    await settle();
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(new RegExp(`^${text.replace(/[.']/g, '\\$&')}$`));
    fireEvent.click(shared());
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('keeps the edit on a failed save and retries the same body', async () => {
    const { putComputerSettings } = setup();
    await settle();
    putComputerSettings.mockRejectedValueOnce(new ApiError(503, 'unknown'));
    putComputerSettings.mockResolvedValueOnce(saved({ isolated: true, version: 1 }));
    fireEvent.click(own());
    fireEvent.click(saveButton());
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save. Try again.");
    expect(own()).toBeChecked();
    expect(saveButton()).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await settle();
    expect(putComputerSettings).toHaveBeenCalledTimes(2);
    expect(putComputerSettings.mock.calls[1]?.[1]).toEqual(putComputerSettings.mock.calls[0]?.[1]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Saved.');
  });

  it('loads the stored settings as the clean state on a conflict and says so without an alert', async () => {
    const { putComputerSettings } = setup();
    await settle();
    const stored = settings({ isolated: true, shared_enabled: true, version: 5 });
    putComputerSettings.mockRejectedValueOnce(
      new ApiError(409, 'conflict', 'version_conflict', {
        code: 'version_conflict',
        settings: stored,
      }),
    );
    fireEvent.click(own());
    saveButton().focus();
    fireEvent.click(saveButton());
    await settle();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reload' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      'These settings changed in another tab. Review and save again.',
    );
    expect(screen.getByRole('status')).toHaveAttribute('data-warning', 'true');
    expect(own()).toBeChecked();
    expect(files()).toBeChecked();
    expect(screen.queryByRole('button', { name: /^Sav/ })).not.toBeInTheDocument();
    expect(own()).toHaveFocus();

    putComputerSettings.mockResolvedValueOnce(saved({ isolated: true, version: 6 }));
    fireEvent.click(files());
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    fireEvent.click(saveButton());
    await settle();
    expect(putComputerSettings.mock.calls[1]?.[1]).toMatchObject({ expected_version: 5 });
  });

  it('shows a retryable error when the settings do not load and keeps the rest of the section', async () => {
    const getComputerSettings = jest
      .fn()
      .mockRejectedValueOnce(new ApiError(502, 'unknown'))
      .mockResolvedValueOnce(settings());
    const api = {
      getComputerSettings,
      getComputerStatus: async () => status(),
    } as unknown as ComputerApi;
    render(
      <>
        <button type="button">Wake and watch</button>
        <ComputerPlacement
          api={api}
          agentId="a1"
          handle="@bot"
          active
          status={null}
          refreshStatus={jest.fn()}
          onUnauthorized={jest.fn()}
        />
      </>,
    );
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load computer settings.");
    expect(screen.getByRole('button', { name: 'Wake and watch' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await settle();
    expect(shared()).toBeChecked();
  });

  it('signs out on a 401 and shows nothing extra on a 404', async () => {
    const getComputerStatus = async () => status();
    const getComputerSettings = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const onUnauthorized = jest.fn();
    const { unmount } = render(
      <ComputerPlacement
        api={{ getComputerSettings, getComputerStatus } as unknown as ComputerApi}
        agentId="a1"
        handle="@bot"
        active
        status={null}
        refreshStatus={jest.fn()}
        onUnauthorized={onUnauthorized}
      />,
    );
    await settle();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    unmount();

    const missing = jest.fn().mockRejectedValue(new ApiError(404, 'not_found'));
    const { container } = render(
      <ComputerPlacement
        api={{ getComputerSettings: missing, getComputerStatus } as unknown as ComputerApi}
        agentId="a1"
        handle="@bot"
        active
        status={null}
        refreshStatus={jest.fn()}
        onUnauthorized={jest.fn()}
      />,
    );
    await settle();
    expect(container).toBeEmptyDOMElement();
  });
});
