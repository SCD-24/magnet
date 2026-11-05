import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '../api';
import type { GateMode } from '../gateApi';
import { AGENT, BUNDLE, fakeGate, OTHER_AGENT, OUTBOUND, RUN, TASK, withGate } from './gateTestKit';
import { PreflightCards, type PreflightCardsProps } from './PreflightCards';

const running: PreflightCardsProps['state'] = { pending: [TASK], owners: { [TASK]: AGENT } };

function list(gate: ReturnType<typeof fakeGate>, state = running) {
  return withGate(
    gate,
    <ol>
      <PreflightCards state={state} />
    </ol>,
  );
}

async function show(gate: ReturnType<typeof fakeGate>, state = running) {
  const view = render(list(gate, state));
  await act(async () => undefined);
  return view;
}

const card = () => screen.queryByRole('article', { name: /@ada can reach outside/ });
const accept = () => screen.getByRole('button', { name: 'Allow for this run' });

describe('the pre-flight card', () => {
  it('lists the agent and its tools and says other sites still ask', async () => {
    await show(fakeGate('enforce'));
    expect(card()).not.toBeNull();
    expect(screen.getByRole('checkbox', { name: /Web search/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /CRM/ })).not.toBeChecked();
    expect(screen.getByText(/Web fetch/)).toBeInTheDocument();
    expect(screen.getByText(/other sites will still ask/i)).toBeInTheDocument();
  });

  it('says what a run grant lifts while it offers one, and not when it offers none', async () => {
    const SENTENCE =
      'Agents can send data to this site without asking, even if a page they read told them to.';
    const gate = fakeGate('enforce');
    await show(gate);
    expect(screen.getByText(SENTENCE)).toBeInTheDocument();
    cleanup();
    const nothing = fakeGate('enforce');
    const [agent] = OUTBOUND;
    nothing.outbound.mockResolvedValue({
      agents: [{ ...agent, tools: agent.tools.filter((tool) => tool.hosts.length === 0) }],
    });
    await show(nothing);
    expect(card()).not.toBeNull();
    expect(screen.queryByText(SENTENCE)).toBeNull();
  });

  it('offers no grant for a tool that names no site', async () => {
    await show(fakeGate('enforce'));
    expect(screen.queryByRole('checkbox', { name: /Web fetch/ })).toBeNull();
  });

  it('accepting writes run grants for what was chosen', async () => {
    const gate = fakeGate('enforce');
    await show(gate);
    expect(accept()).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /Web search/ }));
    fireEvent.click(accept());
    await act(async () => undefined);
    expect(gate.grantRun).toHaveBeenCalledWith(TASK, ['api.search.brave.com']);
    expect(screen.getByRole('status')).toHaveTextContent(/allowed for this run/i);
  });

  it('offers the bundles and writes their hosts, naming the bundle not the host', async () => {
    const gate = fakeGate('enforce');
    gate.listBundles.mockResolvedValue({ bundles: [BUNDLE] });
    await show(gate);
    const crm = screen.getByRole('checkbox', { name: /CRM/ });
    expect(crm.closest('label')).toHaveTextContent('Sales sites');
    expect(crm.closest('label')).not.toHaveTextContent('api.crm.example');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Sales sites' }));
    fireEvent.click(accept());
    await act(async () => undefined);
    expect(gate.grantRun).toHaveBeenCalledWith(TASK, ['api.crm.example', 'docs.crm.example']);
  });

  it('offers an entry kept for another agent; one already covering this agent needs no grant', async () => {
    const gate = fakeGate('enforce');
    gate.listAllow.mockResolvedValue({
      entries: [
        { id: 'a', agentId: null, host: 'all.example.com', source: 'user' },
        { id: 'b', agentId: AGENT, host: 'own.example.com', source: 'user' },
        { id: 'c', agentId: OTHER_AGENT, host: 'other.example.com', source: 'user' },
      ],
    });
    await show(gate);
    expect(screen.getByText(/already allowed/i)).toHaveTextContent(
      'all.example.com, own.example.com',
    );
    expect(screen.queryByRole('checkbox', { name: 'all.example.com' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'other.example.com' }));
    fireEvent.click(accept());
    await act(async () => undefined);
    expect(gate.grantRun).toHaveBeenCalledWith(TASK, ['other.example.com']);
  });

  it('Not now closes it, and it stays closed for that run', async () => {
    const gate = fakeGate('enforce');
    const view = await show(gate);
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(card()).toBeNull();
    expect(gate.grantRun).not.toHaveBeenCalled();
    view.rerender(list(gate, { pending: [TASK, 'NEXT'], owners: { [TASK]: AGENT, NEXT: AGENT } }));
    await act(async () => undefined);
    expect(card()).toBeNull();
  });

  it('shows once per run however many tasks it has', async () => {
    const gate = fakeGate('enforce');
    await show(gate, { pending: [TASK, 'NEXT'], owners: { [TASK]: AGENT, NEXT: AGENT } });
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(gate.taskRun).toHaveBeenCalledTimes(2);
  });

  it('says so when the run has already ended', async () => {
    const gate = fakeGate('enforce');
    gate.grantRun.mockRejectedValue(new ApiError(409, 'conflict', 'run_ended'));
    await show(gate);
    fireEvent.click(screen.getByRole('checkbox', { name: /CRM/ }));
    fireEvent.click(accept());
    await act(async () => undefined);
    expect(screen.getByRole('status')).toHaveTextContent(/already finished/i);
  });

  it('leaves when its task is no longer pending', async () => {
    const gate = fakeGate('enforce');
    const view = await show(gate);
    view.rerender(list(gate, { pending: [], owners: { [TASK]: AGENT } }));
    expect(card()).toBeNull();
  });

  it.each<GateMode>(['off', 'shadow'])('is absent in %s and reads nothing', async (mode) => {
    const gate = fakeGate(mode);
    await show(gate);
    expect(card()).toBeNull();
    expect(gate.taskRun).not.toHaveBeenCalled();
    expect(gate.outbound).not.toHaveBeenCalled();
  });

  it('is absent with skip-all on or the agent override on: nothing would ask', async () => {
    await show(fakeGate('enforce', true));
    expect(card()).toBeNull();
    await show(fakeGate('enforce', false, [AGENT]));
    expect(card()).toBeNull();
  });

  it('is absent for an agent with no outbound tools, a finished task, or no run', async () => {
    await show(fakeGate('enforce'), {
      pending: [TASK],
      owners: { [TASK]: OTHER_AGENT },
    });
    expect(card()).toBeNull();
    const done = fakeGate('enforce');
    done.taskRun.mockResolvedValue({ runId: RUN, agentId: AGENT, open: false });
    await show(done);
    expect(card()).toBeNull();
    const none = fakeGate('enforce');
    none.taskRun.mockResolvedValue({ runId: null, agentId: AGENT, open: true });
    await show(none);
    expect(card()).toBeNull();
  });

  it('every control is a native control in a named group', async () => {
    await show(fakeGate('enforce'));
    expect(screen.getByRole('group', { name: 'Allow for this run' })).toBeInTheDocument();
    for (const box of screen.getAllByRole('checkbox')) expect(box.tagName).toBe('INPUT');
    expect(accept().tagName).toBe('BUTTON');
  });
});
