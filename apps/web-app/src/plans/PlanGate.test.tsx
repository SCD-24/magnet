import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PlanGateView } from '@magnet/api-contract/plan-view';
import { ApiError } from '../api';
import { CHECK_FILES_TEXT, GATE_CLAIM, PR_BLOCKED_TEXT, PlanGate } from './PlanGate';
import { FORCE_LEASE_LABEL, REQUIRE_GATE_LABEL } from './PlanGateSettings';
import { GATE_CHANGED_TEXT, GATE_STEP_UP_TEXT } from './usePlans';

const PLAN = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const COMMIT = 'abcdef0123456789abcdef0123456789abcdef01';
const BASE = '1234567890abcdef1234567890abcdef12345678';
const MARKUP = '<img src=x onerror=alert(1)>.sh';

const GATE: PlanGateView = {
  commit_sha: COMMIT,
  state: 'passed',
  required: true,
  remote_base_sha: BASE,
  clauses: [
    { id: 'tasks', ok: true, detail: 'Every task is done.' },
    { id: 'review', ok: false, detail: 'No reviewer recorded findings.' },
  ],
  check_files: [],
  computed_at: '2026-11-17T10:00:00Z',
  acked_at: null,
};
const SWITCHES = { require_gate: true, force_with_lease: false };

function setup(plan: Partial<Parameters<typeof PlanGate>[0]['plan']> = {}, stepUp = jest.fn()) {
  const api = {
    acknowledgeGate: jest
      .fn()
      .mockResolvedValue({ state: 'passed', commit: COMMIT, acked_at: 'x' }),
    setDevGate: jest.fn().mockResolvedValue(SWITCHES),
  };
  const onReload = jest.fn();
  const onUnauthorized = jest.fn();
  const full = {
    id: PLAN,
    agent_id: AGENT,
    gate: GATE,
    dev_gate: SWITCHES,
    pr_blocked: null,
    ...plan,
  };
  render(<PlanGate {...{ api, onReload, onUnauthorized, stepUp }} plan={full} />);
  return { api, onReload, onUnauthorized, stepUp };
}

describe('PlanGate state', () => {
  it.each([
    ['passed', 'Gate: passed'],
    ['failed', 'Gate: not passed'],
    ['needs_ack', 'Gate: waits for you'],
    ['stale', 'Gate: passed earlier; the plan was reopened, so it counts no more'],
  ] as const)('says %s in words', (state, words) => {
    setup({ gate: { ...GATE, state } });
    expect(screen.getByText(words)).toBeInTheDocument();
  });

  it('shows 12 characters of the commit and of the remote base, and no base when unknown', () => {
    setup();
    expect(
      screen.getByText(`Commit ${COMMIT.slice(0, 12)}, compared with base ${BASE.slice(0, 12)}`),
    ).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(COMMIT.slice(0, 13)))).toBeNull();
  });

  it('shows the commit alone when the base is unknown', () => {
    setup({ gate: { ...GATE, remote_base_sha: null } });
    expect(screen.getByText(`Commit ${COMMIT.slice(0, 12)}`)).toBeInTheDocument();
    expect(screen.queryByText(/compared with base/)).toBeNull();
  });

  it('lists each clause with ok or not ok in words and its detail', () => {
    setup();
    const items = within(screen.getByRole('list', { name: 'Gate clauses' })).getAllByRole(
      'listitem',
    );
    expect(items[0]).toHaveTextContent('tasks: ok. Every task is done.');
    expect(items[1]).toHaveTextContent('review: not ok. No reviewer recorded findings.');
  });

  it('says what the gate cannot show', () => {
    setup();
    expect(screen.getByText(GATE_CLAIM)).toHaveTextContent(
      'It cannot show that the tests are good.',
    );
    expect(GATE_CLAIM).not.toMatch(/approved scripts/);
  });
});

describe('PlanGate acknowledgement', () => {
  const waiting = { ...GATE, state: 'needs_ack' as const, check_files: ['package.json', MARKUP] };

  it('offers the button only for a gate that waits, with the paths as plain text', () => {
    setup({ gate: waiting });
    expect(screen.getByText(CHECK_FILES_TEXT)).toBeInTheDocument();
    expect(screen.getByText('package.json')).toBeInTheDocument();
    expect(screen.getByText(MARKUP)).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });

  it('has no button for a gate that passed', () => {
    setup();
    expect(screen.queryByRole('button', { name: 'I have looked at these changes' })).toBeNull();
  });

  it('acknowledges the commit shown and reads the plan again', async () => {
    const { api, onReload } = setup({ gate: waiting });
    fireEvent.click(screen.getByRole('button', { name: 'I have looked at these changes' }));
    expect(api.acknowledgeGate).toHaveBeenCalledWith(PLAN, COMMIT);
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
  });

  it('says the plan changed on a 409 and reads the plan again', async () => {
    const { api, onReload } = setup({ gate: waiting });
    api.acknowledgeGate.mockRejectedValue(new ApiError(409, 'conflict', 'gate_changed'));
    fireEvent.click(screen.getByRole('button', { name: 'I have looked at these changes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The plan changed. Reload.');
    expect(GATE_CHANGED_TEXT).toBe('The plan changed. Reload.');
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('calls onUnauthorized and shows no text for an unauthorized answer', async () => {
    const { api, onUnauthorized } = setup({ gate: waiting });
    api.acknowledgeGate.mockRejectedValue(new ApiError(401, 'unauthorized'));
    fireEvent.click(screen.getByRole('button', { name: 'I have looked at these changes' }));
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('PlanGate switches', () => {
  it('shows both switches as set and nothing when the plan has neither gate nor settings', () => {
    setup();
    expect(screen.getByRole('switch', { name: REQUIRE_GATE_LABEL })).toBeChecked();
    expect(screen.getByRole('switch', { name: FORCE_LEASE_LABEL })).not.toBeChecked();
    expect(REQUIRE_GATE_LABEL).toBe('Require the gate before a pull request');
    expect(FORCE_LEASE_LABEL).toBe('Allow --force-with-lease on the plan branch');
  });

  it('shows no switch when the plan has no dev_gate', () => {
    setup({ dev_gate: undefined });
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('switches force-with-lease on at once and shows the answer', async () => {
    const { api } = setup();
    api.setDevGate.mockResolvedValue({ ...SWITCHES, force_with_lease: true });
    fireEvent.click(screen.getByRole('switch', { name: FORCE_LEASE_LABEL }));
    expect(api.setDevGate).toHaveBeenCalledWith(AGENT, { force_with_lease: true });
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: FORCE_LEASE_LABEL })).toBeChecked(),
    );
  });

  it('switches the gate on with no step-up', async () => {
    const { api, stepUp } = setup({ dev_gate: { require_gate: false, force_with_lease: false } });
    api.setDevGate.mockResolvedValue(SWITCHES);
    fireEvent.click(screen.getByRole('switch', { name: REQUIRE_GATE_LABEL }));
    expect(api.setDevGate).toHaveBeenCalledWith(AGENT, { require_gate: true });
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: REQUIRE_GATE_LABEL })).toBeChecked(),
    );
    expect(screen.queryByRole('button', { name: 'Verify and switch off' })).toBeNull();
    expect(stepUp).not.toHaveBeenCalled();
  });

  it('asks to confirm when switching the gate off needs a step-up, then starts it', async () => {
    const { api, stepUp } = setup();
    api.setDevGate.mockRejectedValue(new ApiError(403, 'step_up_required', 'step_up_required'));
    fireEvent.click(screen.getByRole('switch', { name: REQUIRE_GATE_LABEL }));
    expect(api.setDevGate).toHaveBeenCalledWith(AGENT, { require_gate: false });
    expect(await screen.findByRole('alert')).toHaveTextContent(GATE_STEP_UP_TEXT);
    expect(screen.getByRole('switch', { name: REQUIRE_GATE_LABEL })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Verify and switch off' }));
    expect(stepUp).toHaveBeenCalledWith({ approvalId: '', threadId: '', agentId: AGENT });
  });
});

describe('PlanGate blocked pull request', () => {
  it('shows the entry only when a pull-request step was blocked', () => {
    setup();
    expect(screen.queryByText(PR_BLOCKED_TEXT)).toBeNull();
  });

  it('says what happened and what to do', () => {
    setup({ pr_blocked: { role: 'open_pr', reason: 'unattended', at: GATE.computed_at } });
    expect(screen.getByText(PR_BLOCKED_TEXT)).toHaveTextContent(
      'An unattended run wanted to open (or merge) a pull request and was stopped. Do it in a chat while you are here, or choose "Ask me every time" in Settings so it can wait for your approval.',
    );
  });
});
