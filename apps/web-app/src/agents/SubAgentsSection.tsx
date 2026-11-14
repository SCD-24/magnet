import type { SubAgentModelSource, SubAgentView, SubAgentsResponse } from '@magnet/api-contract';
import { createContext, useContext, useId, useRef, useState } from 'react';
import { InlineError } from '../states/InlineError';
import { subAgentSummary, subAgentTree, type SubAgentNode } from './subAgentTree';
import { useSubAgents, type LoadSubAgents, type SubAgentsMemo } from './useSubAgents';

export type { LoadSubAgents, SubAgentsMemo } from './useSubAgents';

const SubAgentsContext = createContext<LoadSubAgents | undefined>(undefined);

/** Supplies the sub-agents loader to the thread view. */
export const SubAgentsProvider = SubAgentsContext.Provider;

const STATUS_LABELS: Record<SubAgentView['status'], string> = {
  running: 'Running',
  completed: 'Done',
  failed: 'Failed',
  timed_out: 'Timed out',
  cancelled: 'Cancelled',
};
const MODEL_SOURCE_WORDS: Record<SubAgentModelSource, string> = {
  decision: 'picked by the decider',
  rule: 'picked by the complexity rule',
  parent: 'same as the parent',
};
const LOAD_ERROR = 'Could not load sub-agents.';

/** Props of SubAgentsSection. */
export interface SubAgentsSectionProps {
  /** A task known to have sub-agents: the section loads its list as soon as it is shown. */
  taskId: string;
  /** Overrides the loader from the provider. */
  load?: LoadSubAgents;
  /** Changes whenever the task's sub-agents may have changed; the list then reloads. */
  signal?: number;
  /** Keeps the list and its open state when the section moves to another place in the chat. */
  memo?: SubAgentsMemo;
  /** The task is no longer working; a list that still shows a sub-agent running is reloaded. */
  ended?: boolean;
}

function Tools({ subAgent }: { subAgent: SubAgentView }) {
  if (subAgent.tools.length === 0) return <dd>None</dd>;
  return (
    <dd>
      <ul className="sub-agent-tools">
        {subAgent.tools.map((tool) => (
          <li key={tool.tool_id}>
            {tool.tool_id}
            {tool.actions.length > 0 && <span>: {tool.actions.join(', ')}</span>}
          </li>
        ))}
      </ul>
    </dd>
  );
}

function Skills({ subAgent }: { subAgent: SubAgentView }) {
  if (subAgent.skills.length === 0) return <dd>None</dd>;
  return (
    <dd>
      <ul className="sub-agent-skills">
        {subAgent.skills.map((skill) => (
          <li key={skill.key}>{skill.name}</li>
        ))}
      </ul>
    </dd>
  );
}

/** The model, tier and source in plain words, joined by middle dots; null when none is known. */
function modelLine(subAgent: SubAgentView): string | null {
  const {
    model_provider: provider,
    model_id: id,
    model_tier: tier,
    model_source: source,
  } = subAgent;
  const name = provider && id ? `${provider}/${id}` : (id ?? provider);
  const parts = [name, tier && `${tier} tier`, source && MODEL_SOURCE_WORDS[source]];
  const shown = parts.filter((part): part is string => Boolean(part));
  return shown.length > 0 ? shown.join(' · ') : null;
}

function Model({ subAgent }: { subAgent: SubAgentView }) {
  const line = modelLine(subAgent);
  if (line === null) return null;
  return (
    <>
      <dt>Model</dt>
      <dd>{line}</dd>
    </>
  );
}

function Row({ node }: { node: SubAgentNode }) {
  const { subAgent, children } = node;
  return (
    <li className="sub-agent" data-status={subAgent.status}>
      <details>
        <summary>
          <bdi className="sub-agent-name">{subAgent.name}</bdi>{' '}
          <span className="sub-agent-status">{STATUS_LABELS[subAgent.status]}</span>
        </summary>
        <dl className="sub-agent-details">
          <dt>Tools</dt>
          <Tools subAgent={subAgent} />
          <dt>Skills</dt>
          <Skills subAgent={subAgent} />
          <Model subAgent={subAgent} />
        </dl>
      </details>
      {children.length > 0 && <List nodes={children} nested />}
    </li>
  );
}

function List({ nodes, nested }: { nodes: SubAgentNode[]; nested?: boolean }) {
  return (
    <ul className={nested ? 'sub-agent-list sub-agent-children' : 'sub-agent-list'}>
      {nodes.map((node) => (
        <Row key={node.subAgent.id} node={node} />
      ))}
    </ul>
  );
}

function Panel({ data }: { data: SubAgentsResponse }) {
  return (
    <>
      <List nodes={subAgentTree(data.sub_agents)} />
      {data.truncated && (
        <p className="sub-agents-note">
          Only the first {data.sub_agents.length} sub-agents are shown.
        </p>
      )}
    </>
  );
}

/** One summary line that opens the list: a chat with many sub-agents stays readable. */
function Disclosure({ data, memo }: { data: SubAgentsResponse; memo: SubAgentsMemo }) {
  const [open, setOpen] = useState(memo.open === true);
  const panelId = useId();
  const toggle = (): void => {
    memo.open = !open;
    setOpen(!open);
  };
  return (
    <>
      <button
        type="button"
        className="sub-agents-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={toggle}
      >
        <span className="sub-agents-chevron" aria-hidden="true" />
        {subAgentSummary(data.sub_agents)}
      </button>
      <div id={panelId} className="sub-agents-panel" hidden={!open}>
        {open && <Panel data={data} />}
      </div>
    </>
  );
}

/**
 * The sub-agents a task created, running or ended: one summary line that opens the list, where
 * each has its status, tools and skills and sits under the sub-agent that created it. Names are
 * untrusted and render as plain text. A task that turns out to have none renders nothing.
 * @param props - the task id, an optional loader, the change signal, the memo and `ended`.
 * @returns the section, or nothing when there is no loader or no sub-agent.
 */
export function SubAgentsSection({ taskId, load, signal, memo, ended }: SubAgentsSectionProps) {
  const provided = useContext(SubAgentsContext);
  const loader = load ?? provided;
  const own = useRef<SubAgentsMemo>({});
  const kept = memo ?? own.current;
  const { state, retry } = useSubAgents({ taskId, load: loader, signal, memo: kept, ended });
  if (!loader) return null;
  if (state.phase === 'ready' && state.data.sub_agents.length === 0) return null;
  return (
    <section className="sub-agents" aria-label="Sub-agents">
      {state.phase === 'loading' && (
        <p className="sub-agents-status" role="status">
          Loading sub-agents…
        </p>
      )}
      {state.phase === 'error' && (
        <InlineError className="sub-agents-error" message={LOAD_ERROR} onRetry={retry} />
      )}
      {state.phase === 'ready' && <Disclosure data={state.data} memo={kept} />}
    </section>
  );
}
