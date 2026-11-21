import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { DEV_STANDARDS, type DevStandardsDoc } from '@magnet/api-contract/dev-standards';
import {
  DEV_SETTINGS,
  type DevSettingSpec,
  type DevSettingsView,
} from '@magnet/api-contract/dev-settings';
import { ApiError } from '../api';
import { DevelopmentPage } from './DevelopmentPage';
import type { DevelopmentApi } from './developmentApi';

const EMPTY: DevSettingsView = { values: {} };
const STEP_UP = new ApiError(403, 'step_up_required');
/** Every key on, as a deployment that ships all of them. */
const ALL_ON: Record<string, DevSettingSpec> = Object.fromEntries(
  Object.entries(DEV_SETTINGS).map(([key, spec]) => [key, { ...spec, on: true }]),
);
const WITHOUT_HOSTS = {
  ...DEV_SETTINGS,
  registry_hosts: { ...DEV_SETTINGS.registry_hosts, on: false },
};

function fakeClient(view: DevSettingsView = EMPTY) {
  return {
    get: jest.fn().mockResolvedValue(view),
    put: jest.fn().mockResolvedValue(view),
    getAgent: jest.fn(),
    putAgent: jest.fn(),
    getStandards: jest.fn().mockResolvedValue({}),
    putStandards: jest.fn(async (doc: DevStandardsDoc) => doc),
    getAgentStandards: jest.fn(),
    putAgentStandards: jest.fn(),
  } satisfies Record<keyof DevelopmentApi, jest.Mock>;
}

async function renderPage(
  client = fakeClient(),
  catalogue: Readonly<Record<string, DevSettingSpec>> = DEV_SETTINGS,
) {
  const stepUp = jest.fn().mockResolvedValue(undefined);
  const onUnauthorized = jest.fn();
  const onOpenAccount = jest.fn();
  render(
    <DevelopmentPage
      client={client}
      stepUp={stepUp}
      onUnauthorized={onUnauthorized}
      onOpenAccount={onOpenAccount}
      catalogue={catalogue}
    />,
  );
  await screen.findByRole('heading', { level: 2, name: 'Review' });
  return { client, stepUp, onUnauthorized, onOpenAccount };
}

const headings = (level: number) =>
  screen.getAllByRole('heading', { level }).map((heading) => heading.textContent);

describe('DevelopmentPage content', () => {
  it('shows only the keys that are on and allow the user scope, by group', async () => {
    await renderPage();
    expect(screen.getByRole('heading', { level: 1, name: 'Development' })).toBeInTheDocument();
    expect(headings(2)).toEqual([
      'Planning',
      'Review',
      'Checks and the gate',
      'Sub-agents',
      'Jobs and network',
      'After the pull request',
      'Standards',
    ]);
    expect(screen.getByRole('checkbox', { name: DEV_SETTINGS.require_gate.label })).toBeVisible();
    expect(
      screen.getByRole('checkbox', { name: DEV_SETTINGS.force_with_lease.label }),
    ).toBeVisible();
    // Repo-scoped: absent even though it is on.
    expect(screen.queryByText(DEV_SETTINGS.no_checks.label)).not.toBeInTheDocument();
  });

  it('hides a key that is off', async () => {
    const catalogue = { ...DEV_SETTINGS, test_first: { ...DEV_SETTINGS.test_first, on: false } };
    await renderPage(fakeClient(), catalogue);
    expect(screen.queryByText(DEV_SETTINGS.test_first.label)).not.toBeInTheDocument();
    expect(screen.getByText(DEV_SETTINGS.question_style.label)).toBeVisible();
  });

  it('orders the groups with their plain headings when every key is on', async () => {
    await renderPage(fakeClient(), ALL_ON);
    expect(headings(2)).toEqual([
      'Planning',
      'Review',
      'Checks and the gate',
      'Sub-agents',
      'Jobs and network',
      'After the pull request',
      'Standards',
    ]);
    expect(screen.queryByText(ALL_ON.no_checks.label)).not.toBeInTheDocument();
  });

  it('says a guidance key is not checked', async () => {
    await renderPage();
    const guidance = Object.values(DEV_SETTINGS).filter(
      (spec) => spec.on && spec.enforced === 'guidance' && spec.scopes.includes('user'),
    );
    expect(screen.getAllByText('The agent is told this. Magnet cannot check it.')).toHaveLength(
      guidance.length,
    );
  });

  it('always shows the attended-runs line under the hosts control, and only there', async () => {
    await renderPage();
    expect(
      screen.getByText(
        'Hosts you add are reached only while you attend the run. Unattended runs use the fixed list. Added hosts get no credentials.',
      ),
    ).toBeInTheDocument();
  });

  it('has no hosts line when the hosts key is off', async () => {
    await renderPage(fakeClient(), WITHOUT_HOSTS);
    expect(screen.queryByText(/Hosts you add/)).not.toBeInTheDocument();
  });

  it('points to Account and to the per-agent setup with two fixed lines', async () => {
    await renderPage();
    expect(screen.getByText('Pull request approval is under Account.')).toBeInTheDocument();
    expect(
      screen.getByText('Sub-agents are switched on or off per agent, in its setup.'),
    ).toBeInTheDocument();
  });

  it('says when the settings cannot be read', async () => {
    const client = fakeClient();
    client.get.mockRejectedValue(new Error('down'));
    render(<DevelopmentPage client={client} stepUp={jest.fn()} onUnauthorized={jest.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be read');
  });
});

describe('follow-up keys', () => {
  const view: DevSettingsView = {
    values: {
      follow_up: { value: false, source: 'user' },
      follow_up_days: { value: 7, source: 'user' },
    },
  };

  it('shows both as text with a link to Account, and no input or Reset', async () => {
    const { onOpenAccount } = await renderPage(fakeClient(view));
    const group = screen.getByRole('region', { name: 'After the pull request' });
    expect(within(group).getByText(DEV_SETTINGS.follow_up.label)).toBeInTheDocument();
    expect(group).toHaveTextContent(`${DEV_SETTINGS.follow_up_days.label}: 7`);
    expect(group).toHaveTextContent(`${DEV_SETTINGS.follow_up.label}: Off`);
    expect(within(group).queryByRole('spinbutton')).not.toBeInTheDocument();
    expect(
      within(group).queryByRole('checkbox', { name: DEV_SETTINGS.follow_up.label }),
    ).toBeNull();
    expect(within(group).queryByRole('button', { name: /Reset Follow/ })).not.toBeInTheDocument();
    const link = within(group).getByRole('link', { name: 'Change this under Account' });
    expect(link).toHaveAttribute('href', '/settings/account');
    fireEvent.click(link);
    expect(onOpenAccount).toHaveBeenCalledTimes(1);
  });

  it('never names either key in a write', async () => {
    const client = fakeClient(view);
    await renderPage(client);
    fireEvent.click(screen.getByRole('checkbox', { name: DEV_SETTINGS.force_with_lease.label }));
    await act(async () => undefined);
    expect(client.put).toHaveBeenCalledWith({ set: { force_with_lease: true } });
    expect(JSON.stringify(client.put.mock.calls)).not.toMatch(/follow_up/);
  });
});

describe('writing', () => {
  it('shows the change at once, writes one key and reads again', async () => {
    const client = fakeClient();
    await renderPage(client);
    const box = screen.getByRole('checkbox', { name: DEV_SETTINGS.force_with_lease.label });
    fireEvent.click(box);
    expect(box).toBeChecked();
    await act(async () => undefined);
    expect(client.put).toHaveBeenCalledWith({ set: { force_with_lease: true } });
    expect(client.get).toHaveBeenCalledTimes(2);
  });

  it('resets a changed key with a clear', async () => {
    const client = fakeClient({ values: { require_gate: { value: true, source: 'user' } } });
    client.get.mockResolvedValueOnce({ values: { require_gate: { value: true, source: 'user' } } });
    client.get.mockResolvedValue(EMPTY);
    await renderPage(client);
    expect(screen.getByText('changed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Reset Require the gate/ }));
    await act(async () => undefined);
    expect(client.put).toHaveBeenCalledWith({ clear: ['require_gate'] });
    expect(screen.queryByText('changed')).not.toBeInTheDocument();
  });

  it('rolls a failed write back and says so', async () => {
    const client = fakeClient();
    client.put.mockRejectedValue(new ApiError(500, 'validation'));
    await renderPage(client);
    const box = screen.getByRole('checkbox', { name: DEV_SETTINGS.force_with_lease.label });
    fireEvent.click(box);
    await act(async () => undefined);
    expect(box).not.toBeChecked();
    expect(screen.getByRole('alert')).toHaveTextContent('That was not saved.');
  });

  it('hands an expired session to the app', async () => {
    const client = fakeClient();
    client.put.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = await renderPage(client);
    fireEvent.click(screen.getByRole('checkbox', { name: DEV_SETTINGS.force_with_lease.label }));
    await act(async () => undefined);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('sends no host that fails validation', async () => {
    const client = fakeClient();
    await renderPage(client);
    fireEvent.change(screen.getByRole('textbox', { name: 'Add a host' }), {
      target: { value: '10.0.0.1:8080' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await act(async () => undefined);
    expect(client.put).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a host name');
  });
});

/** One action per loosening key that makes the write the catalogue calls loosening. */
const LOOSENING_ACTIONS: Array<[string, string, () => void]> = [
  [
    'require_gate',
    'This lets pull requests open without waiting for the gate.',
    () => fireEvent.click(screen.getByRole('checkbox', { name: ALL_ON.require_gate.label })),
  ],
  [
    'plan_approval',
    'This lets plans start without your approval.',
    () => fireEvent.click(screen.getByRole('radio', { name: 'never' })),
  ],
  [
    'plan_approval_tasks',
    'This lets larger plans start without your approval.',
    () => {
      const input = screen.getByRole('spinbutton', { name: ALL_ON.plan_approval_tasks.label });
      fireEvent.change(input, { target: { value: '9' } });
      fireEvent.keyDown(input, { key: 'Enter' });
    },
  ],
  [
    'review_mode',
    'This lets work ship with less review, or none.',
    () =>
      fireEvent.click(
        within(screen.getByRole('group', { name: ALL_ON.review_mode.label })).getByRole('radio', {
          name: 'off',
        }),
      ),
  ],
  [
    'gate_clauses_off',
    'This switches off a gate clause, so the gate checks less.',
    () => fireEvent.click(screen.getByRole('checkbox', { name: 'base' })),
  ],
  [
    'registry_hosts',
    'This lets runs you attend reach more package hosts.',
    () => {
      fireEvent.change(screen.getByRole('textbox', { name: 'Add a host' }), {
        target: { value: 'pkgs.example.org' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    },
  ],
];

describe('the Standards part', () => {
  it('shows the editor bound to the user document with its hint and saves through putStandards', async () => {
    const client = fakeClient();
    client.getStandards.mockResolvedValue({ coding: { max_nesting: 3 } });
    await renderPage(client);
    const form = await screen.findByRole('form', { name: 'Standards' });
    expect(within(form).getByLabelText(DEV_STANDARDS.coding.max_nesting.label)).toHaveValue(3);
    fireEvent.change(within(form).getByLabelText(DEV_STANDARDS.coding.max_nesting.label), {
      target: { value: '' },
    });
    expect(screen.getByText('Nothing set: agents carry no standards.')).toBeInTheDocument();
    fireEvent.click(within(form).getByRole('button', { name: 'Save standards' }));
    await act(async () => undefined);
    expect(client.putStandards).toHaveBeenCalledWith({});
  });
});

describe('a loosening write without a step-up', () => {
  it.each(LOOSENING_ACTIONS)(
    '%s: says what is lowered, then starts the step-up',
    async (key, sentence, act1) => {
      const client = fakeClient({ values: { require_gate: { value: true, source: 'user' } } });
      client.put.mockRejectedValue(STEP_UP);
      const { stepUp } = await renderPage(client, ALL_ON);
      act1();
      await act(async () => undefined);
      expect(client.put).toHaveBeenCalledTimes(1);
      expect(
        Object.keys(client.put.mock.calls[0][0].set ?? client.put.mock.calls[0][0].clear),
      ).toContain(key);
      expect(screen.getByRole('status')).toHaveTextContent(sentence);
      expect(stepUp).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: "Confirm it's you" }));
      expect(stepUp).toHaveBeenCalledWith({ approvalId: '', threadId: '', returnTo: 'settings' });
    },
  );
});
