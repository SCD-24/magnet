import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import { BUILTIN_AGENT_TEMPLATES } from '@magnet/api-contract/agent-templates';
import type { AgentTemplateItem, AgentTemplatesApi } from '../agentsPage/agentTemplatesApi';
import type { Agent, Api } from '../api';
import { NewAgentModal } from './NewAgentModal';
import { useNewAgentForm } from './useNewAgentForm';

const WORKER_A = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const WORKER_B = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const WORKERS: Agent[] = [
  { id: WORKER_A, handle: '@worker-a', status: 'active' },
  { id: WORKER_B, handle: '@worker-b', status: 'active' },
];
const BUILTINS: AgentTemplateItem[] = BUILTIN_AGENT_TEMPLATES.map((t) => ({
  ...t,
  builtin: true,
  customized: false,
}));

/** Renders the modal with the built-in templates and the given agents. */
function setup(agents: Agent[]): void {
  const api = { listModels: jest.fn().mockResolvedValue({ models: [] }) } as unknown as Api;
  const templates = {
    listTemplates: jest.fn().mockResolvedValue(BUILTINS),
  } as unknown as AgentTemplatesApi;
  render(
    <NewAgentModal
      api={api}
      agents={agents}
      templates={templates}
      onClose={jest.fn()}
      onCreated={jest.fn()}
      onUnauthorized={jest.fn()}
      onPlaced={jest.fn()}
      onRemoved={jest.fn()}
      onOpenAgent={jest.fn()}
    />,
  );
}

async function ready(): Promise<void> {
  await screen.findByRole('radio', { name: /Developer/ });
}

describe('coordinator delegate preselection', () => {
  it('ticks every active agent for a coordinator, and no inactive one', async () => {
    const archived: Agent = { id: 'OLD', handle: '@old', status: 'archived' };
    setup([...WORKERS, archived]);
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    expect(screen.queryByRole('group', { name: 'Can delegate to' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /Coordinator/ }));
    expect(screen.getByRole('checkbox', { name: '@worker-a' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '@worker-b' })).toBeChecked();
    expect(screen.queryByRole('checkbox', { name: '@old' })).toBeNull();
  });

  it('keeps a target unticked once the user unticked it', async () => {
    setup(WORKERS);
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Coordinator/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: '@worker-a' }));
    fireEvent.click(screen.getByRole('radio', { name: /Dev/ }));
    fireEvent.click(screen.getByRole('radio', { name: /Coordinator/ }));
    expect(screen.getByRole('checkbox', { name: '@worker-a' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: '@worker-b' })).toBeChecked();
  });

  it('preselects agents that load after the coordinator was picked; other templates start empty', () => {
    const own = (agents: Agent[]) => agents.map((agent) => ({ agent, state: 'active' as const }));
    const deps = (ownAgents: ReturnType<typeof own>, key: string) => ({
      api: { listModels: jest.fn().mockResolvedValue({ models: [] }) } as unknown as Api,
      ownAgents,
      onUnauthorized: jest.fn(),
      onCreated: jest.fn(),
      options: [{ key, suggestedHandle: 'x', suggestedTitle: 'X' }] as never,
      initialChoice: key,
    });
    const late = renderHook((d) => useNewAgentForm(d), { initialProps: deps([], 'coordinator') });
    expect(late.result.current.delegates).toEqual([]);
    late.rerender(deps(own(WORKERS), 'coordinator'));
    expect(late.result.current.delegates).toEqual([WORKER_A, WORKER_B]);
    const other = renderHook((d) => useNewAgentForm(d), { initialProps: deps(own(WORKERS), 'qa') });
    expect(other.result.current.delegates).toEqual([]);
  });

  it('picks nothing, and does not fail, when the definition it was opened with is not on offer', () => {
    const deps = {
      api: { listModels: jest.fn().mockResolvedValue({ models: [] }) } as unknown as Api,
      ownAgents: [],
      onUnauthorized: jest.fn(),
      onCreated: jest.fn(),
      options: [{ key: 'writer', suggestedHandle: 'w', suggestedTitle: 'W' }] as never,
      initialChoice: 'dev',
    };
    const { result } = renderHook(() => useNewAgentForm(deps));
    expect(result.current.choice).toBeNull();
  });
});
