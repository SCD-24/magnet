import { act, fireEvent, render, screen } from '@testing-library/react';
import { DEV_SETTINGS, type DevSettingsView } from '@magnet/api-contract/dev-settings';
import { DEV_STANDARDS, type DevStandardsDoc } from '@magnet/api-contract/dev-standards';
import { ApiError } from '../api';
import { AgentDevelopmentSection } from './AgentDevelopmentSection';
import { DevelopmentProvider } from './DevelopmentContext';
import type { DevelopmentApi } from './developmentApi';

const AGENT = 'agent-1';
const GATE = DEV_SETTINGS.require_gate.label;
const LEASE = DEV_SETTINGS.force_with_lease.label;
const VIEW: DevSettingsView = {
  values: {
    require_gate: { value: true, source: 'agent' },
    force_with_lease: { value: true, source: 'user' },
  },
};

function fakeClient(view: DevSettingsView = VIEW) {
  return {
    get: jest.fn().mockResolvedValue(view),
    put: jest.fn(),
    getAgent: jest.fn().mockResolvedValue(view),
    putAgent: jest.fn().mockResolvedValue(view),
    getStandards: jest.fn(),
    putStandards: jest.fn(),
    getAgentStandards: jest.fn().mockResolvedValue({}),
    putAgentStandards: jest.fn(async (_id: string, doc: DevStandardsDoc) => doc),
  } satisfies Record<keyof DevelopmentApi, jest.Mock>;
}

async function show(client: DevelopmentApi | undefined, on = true) {
  const stepUp = jest.fn().mockResolvedValue(undefined);
  const onUnauthorized = jest.fn();
  const probe = { on, loaded: true, settings: null, reload: () => Promise.resolve() };
  const view = render(
    <DevelopmentProvider client={client} probe={probe}>
      <AgentDevelopmentSection agentId={AGENT} stepUp={stepUp} onUnauthorized={onUnauthorized} />
    </DevelopmentProvider>,
  );
  return { stepUp, onUnauthorized, container: view.container };
}

async function open() {
  fireEvent.click(screen.getByRole('button', { name: 'Development' }));
  await act(async () => undefined);
}

describe('AgentDevelopmentSection', () => {
  it('renders nothing and calls nothing when the feature is off or there is no client', async () => {
    const client = fakeClient();
    const off = await show(client, false);
    expect(off.container).toBeEmptyDOMElement();
    const none = await show(undefined);
    expect(none.container).toBeEmptyDOMElement();
    expect(client.getAgent).not.toHaveBeenCalled();
    expect(client.getAgentStandards).not.toHaveBeenCalled();
  });

  it('is collapsed until opened, then shows each agent-scope key with its source', async () => {
    const client = fakeClient();
    await show(client);
    const toggle = screen.getByRole('button', { name: 'Development' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(client.getAgent).not.toHaveBeenCalled();
    await open();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(client.getAgent).toHaveBeenCalledWith(AGENT);
    expect(screen.getByRole('checkbox', { name: GATE })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: LEASE })).toBeChecked();
    expect(screen.getByText('Now from: this agent')).toBeInTheDocument();
    expect(screen.getByText('Now from: your default')).toBeInTheDocument();
    expect(screen.queryByText(DEV_SETTINGS.follow_up.label)).not.toBeInTheDocument();
  });

  it('says built-in default when no row holds the key', async () => {
    await show(fakeClient({ values: {} }));
    await open();
    const shown = Object.values(DEV_SETTINGS).filter((s) => s.on && s.scopes.includes('agent'));
    expect(screen.getAllByText('Now from: built-in default')).toHaveLength(shown.length);
    expect(screen.queryByRole('button', { name: /Use my default/ })).not.toBeInTheDocument();
  });

  it('writes the agent value on a change and clears it on Use my default', async () => {
    const client = fakeClient();
    await show(client);
    await open();
    fireEvent.click(screen.getByRole('checkbox', { name: LEASE }));
    await act(async () => undefined);
    expect(client.putAgent).toHaveBeenLastCalledWith(AGENT, { set: { force_with_lease: false } });
    fireEvent.click(screen.getByRole('button', { name: `Use my default: ${GATE}` }));
    await act(async () => undefined);
    expect(client.putAgent).toHaveBeenLastCalledWith(AGENT, { clear: ['require_gate'] });
    expect(screen.queryByRole('button', { name: `Use my default: ${LEASE}` })).toBeNull();
  });

  it('asks for a step-up with the fixed sentence when the server wants one', async () => {
    const client = fakeClient();
    client.putAgent.mockRejectedValue(new ApiError(403, 'step_up_required'));
    const { stepUp } = await show(client);
    await open();
    fireEvent.click(screen.getByRole('checkbox', { name: GATE }));
    await act(async () => undefined);
    expect(
      screen.getByText('This lets pull requests open without waiting for the gate.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: GATE })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: "Confirm it's you" }));
    expect(stepUp).toHaveBeenCalledWith({ approvalId: '', agentId: AGENT });
  });

  it('shows a save error for another failure and signs out on 401', async () => {
    const client = fakeClient();
    client.putAgent.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    const { onUnauthorized } = await show(client);
    await open();
    fireEvent.click(screen.getByRole('checkbox', { name: LEASE }));
    await act(async () => undefined);
    expect(screen.getByRole('alert')).toHaveTextContent('That was not saved. Try again.');
    client.putAgent.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    fireEvent.click(screen.getByRole('checkbox', { name: LEASE }));
    await act(async () => undefined);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('shows its own error line when the load fails and keeps the toggle', async () => {
    const client = fakeClient();
    client.getAgent.mockRejectedValue(new ApiError(500, 'unknown'));
    await show(client);
    await open();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The development settings of this agent could not be read.',
    );
    expect(screen.getByRole('button', { name: 'Development' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('holds a second, lazy disclosure with the editor bound to the agent override', async () => {
    const client = fakeClient();
    await show(client);
    const toggle = screen.getByRole('button', { name: 'Standards for this agent' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(client.getAgentStandards).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    await act(async () => undefined);
    expect(client.getAgentStandards).toHaveBeenCalledWith(AGENT);
    expect(screen.getByText('Nothing set: this agent uses your standards.')).toBeInTheDocument();
    const nesting = DEV_STANDARDS.coding.max_nesting.label;
    fireEvent.change(screen.getByLabelText(nesting), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save standards' }));
    await act(async () => undefined);
    expect(client.putAgentStandards).toHaveBeenCalledWith(AGENT, { coding: { max_nesting: 4 } });
  });
});
