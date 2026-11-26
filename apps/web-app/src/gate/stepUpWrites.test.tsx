import { act, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '../api';
import { AllowlistSection } from './AllowlistSection';
import { BundlesSection } from './BundlesSection';
import { AGENT, BUNDLE, fakeGate, withGate } from './gateTestKit';
import { ReachOutsideSection } from './ReachOutsideSection';

const STEP_UP = "Confirm it's you to turn this on.";
const VERIFIED = 'Verified. You can turn it on now.';
const GENERIC = 'Something went wrong. Try again.';
const stepUpError = () => new ApiError(403, 'step_up_required', 'step_up_required');
const flush = () => act(async () => undefined);
const verifyButton = (name: string) => screen.queryByRole('button', { name });

describe('Can reach outside: turning the override on', () => {
  const LABEL = 'May act on web content without asking';
  const VERIFY = 'Verify to let it act on web content';
  async function show(gate: ReturnType<typeof fakeGate>, resumed = false) {
    const stepUp = jest.fn().mockResolvedValue(undefined);
    const props = { agentId: AGENT, stepUp, onUnauthorized: jest.fn(), resumed };
    render(withGate(gate, <ReachOutsideSection {...props} />));
    await flush();
    return stepUp;
  }

  it('offers Verify when the backend asks for a step-up, and starts it for this agent', async () => {
    const gate = fakeGate('enforce');
    gate.setOverride.mockRejectedValue(stepUpError());
    const stepUp = await show(gate);
    fireEvent.click(screen.getByRole('checkbox', { name: LABEL }));
    await flush();
    expect(screen.getByText(STEP_UP)).toBeInTheDocument();
    expect(stepUp).not.toHaveBeenCalled();
    fireEvent.click(verifyButton(VERIFY) as HTMLElement);
    expect(stepUp).toHaveBeenCalledWith({ approvalId: '', agentId: AGENT, overrideAgentId: AGENT });
  });

  it('comes back from the step-up saying so, with nothing written for the user', async () => {
    const gate = fakeGate('enforce');
    await show(gate, true);
    expect(screen.getByText(VERIFIED)).toBeInTheDocument();
    expect(verifyButton(VERIFY)).toBeNull();
    expect(gate.setOverride).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', { name: LABEL }));
    await flush();
    expect(gate.setOverride).toHaveBeenCalledWith(AGENT, true);
  });

  it('keeps the generic sentence and no Verify for another failure', async () => {
    const gate = fakeGate('enforce');
    gate.setOverride.mockRejectedValue(new ApiError(500, 'unknown'));
    await show(gate);
    fireEvent.click(screen.getByRole('checkbox', { name: LABEL }));
    await flush();
    expect(screen.getByText(GENERIC)).toBeInTheDocument();
    expect(verifyButton(VERIFY)).toBeNull();
  });
});

describe('Allowed sites: an all-agent add', () => {
  const VERIFY = 'Verify to allow this site for all agents';
  const agents = [{ id: AGENT, handle: 'ada', status: 'active' }] as never;
  async function show(gate: ReturnType<typeof fakeGate>, resumeHost?: string) {
    const stepUp = jest.fn().mockResolvedValue(undefined);
    const common = { gate, entries: [], agents, reload: jest.fn().mockResolvedValue(undefined) };
    const props = { ...common, stepUp, onUnauthorized: jest.fn(), resumeHost };
    render(withGate(gate, <AllowlistSection {...props} />));
    await flush();
    return stepUp;
  }
  async function add(host: string, agentId = '') {
    fireEvent.change(screen.getByLabelText('Site'), { target: { value: host } });
    fireEvent.change(screen.getByLabelText('For'), { target: { value: agentId } });
    fireEvent.click(screen.getByRole('button', { name: 'Allow site' }));
    await flush();
  }

  it('offers Verify carrying the site back to settings', async () => {
    const gate = fakeGate('enforce');
    gate.addAllow.mockRejectedValue(stepUpError());
    const stepUp = await show(gate);
    await add('api.example.com');
    expect(screen.getByText(STEP_UP)).toBeInTheDocument();
    expect(screen.getByLabelText('Site')).toHaveValue('api.example.com');
    fireEvent.click(verifyButton(VERIFY) as HTMLElement);
    expect(stepUp).toHaveBeenCalledWith({
      approvalId: '',
      threadId: '',
      returnTo: 'settings',
      allowHost: 'api.example.com',
    });
  });

  it('comes back with the site in the form and says verified', async () => {
    const gate = fakeGate('enforce');
    await show(gate, 'api.example.com');
    expect(screen.getByLabelText('Site')).toHaveValue('api.example.com');
    expect(screen.getByText(VERIFIED)).toBeInTheDocument();
    expect(gate.addAllow).not.toHaveBeenCalled();
  });

  it('offers no Verify for a one-agent add, which never needs it', async () => {
    const gate = fakeGate('enforce');
    gate.addAllow.mockRejectedValue(stepUpError());
    await show(gate);
    await add('api.example.com', AGENT);
    expect(gate.addAllow).toHaveBeenCalledWith('api.example.com', AGENT);
    expect(verifyButton(VERIFY)).toBeNull();
  });

  it('keeps the generic sentence for another failure', async () => {
    const gate = fakeGate('enforce');
    gate.addAllow.mockRejectedValue(new ApiError(500, 'unknown'));
    await show(gate);
    await add('api.example.com');
    expect(screen.getByText(GENERIC)).toBeInTheDocument();
    expect(verifyButton(VERIFY)).toBeNull();
  });
});

describe('Site bundles: allowing or growing a bundle', () => {
  const VERIFY = 'Verify to change this bundle';
  const toStepUp = { approvalId: '', threadId: '', returnTo: 'settings', bundleId: BUNDLE.id };
  async function show(gate: ReturnType<typeof fakeGate>, resumeBundleId?: string) {
    const stepUp = jest.fn().mockResolvedValue(undefined);
    const common = {
      gate,
      bundles: [BUNDLE],
      entries: [],
      reload: jest.fn().mockResolvedValue(undefined),
    };
    const props = { ...common, stepUp, onUnauthorized: jest.fn(), resumeBundleId };
    render(withGate(gate, <BundlesSection {...props} />));
    await flush();
    return stepUp;
  }

  it('offers Verify when allowing a bundle needs a step-up', async () => {
    const gate = fakeGate('enforce');
    gate.setBundleAllowed.mockRejectedValue(stepUpError());
    const stepUp = await show(gate);
    fireEvent.click(screen.getByRole('checkbox', { name: `Allow ${BUNDLE.name}` }));
    await flush();
    expect(gate.setBundleAllowed).toHaveBeenCalledWith(BUNDLE.id, true);
    expect(screen.getByText(STEP_UP)).toBeInTheDocument();
    fireEvent.click(verifyButton(VERIFY) as HTMLElement);
    expect(stepUp).toHaveBeenCalledWith(toStepUp);
  });

  it('offers Verify when an edit that adds sites needs a step-up', async () => {
    const gate = fakeGate('enforce');
    gate.editBundle.mockRejectedValue(stepUpError());
    const stepUp = await show(gate);
    fireEvent.click(screen.getByRole('button', { name: `Edit ${BUNDLE.name}` }));
    const sites = screen.getByLabelText(`Sites of ${BUNDLE.name}, one per line`);
    fireEvent.change(sites, { target: { value: 'api.crm.example\nnew.crm.example' } });
    fireEvent.click(screen.getByRole('button', { name: `Save ${BUNDLE.name}` }));
    await flush();
    expect(screen.getByText(STEP_UP)).toBeInTheDocument();
    fireEvent.click(verifyButton(VERIFY) as HTMLElement);
    expect(stepUp).toHaveBeenCalledWith(toStepUp);
  });

  it('comes back from the step-up saying verified', async () => {
    const gate = fakeGate('enforce');
    await show(gate, BUNDLE.id);
    expect(screen.getByText(VERIFIED)).toBeInTheDocument();
    expect(gate.setBundleAllowed).not.toHaveBeenCalled();
  });

  it('keeps the generic sentence and no Verify for another failure', async () => {
    const gate = fakeGate('enforce');
    gate.setBundleAllowed.mockRejectedValue(new ApiError(500, 'unknown'));
    await show(gate);
    fireEvent.click(screen.getByRole('checkbox', { name: `Allow ${BUNDLE.name}` }));
    await flush();
    expect(screen.getByText(GENERIC)).toBeInTheDocument();
    expect(verifyButton(VERIFY)).toBeNull();
  });
});
