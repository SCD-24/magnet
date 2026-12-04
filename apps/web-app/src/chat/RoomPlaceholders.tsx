import type { TaskStatusResponse } from '@magnet/api-contract';
import { useEffect, useState } from 'react';
import type { AliveStatus } from '@magnet/runtime-contracts';
import type { Agent } from '../api';
import type { AgentChatLink } from './AgentMessageCard';
import type { TaskTraces } from './agentActivity';
import type { PendingView } from './chatState';
import type { TaskFacts, ToolProgressItem, Turn } from './chatTypes';
import { formatHandle } from './handle';
import { FailureCard, PendingRow } from './PendingTurns';
import { since } from './statusSnapshot';
import type { StopPhase } from './stopState';
import type { WorkingFor } from './workingFor';

/** An agent a room member delegated to and waits on: what it does, and when it last did anything. */
export interface DelegateView {
  agent: Pick<Agent, 'id' | 'handle'>;
  /** Label of the tool it runs; absent while it thinks. */
  step?: string;
  /** ISO time of its latest event, once one was seen. */
  lastAt?: string;
  /** Its chat, at the delegation. */
  link: AgentChatLink;
}

/** The rail's trackers of the whole stream, which a room reads its members' delegates from. */
export interface DelegateSources {
  /** Agents working for another agent, by agent id. */
  workingFor: Readonly<Record<string, WorkingFor>>;
  taskTraces: TaskTraces;
}

/** One woken agent's placeholder in a room: its own task and its own clock. */
export interface AgentPlaceholder {
  taskId: string;
  agent: Pick<Agent, 'id' | 'handle'>;
  phase: PendingView['phase'];
  /** 'paused': ISO time the user took over this agent's desktop. */
  pausedSince?: string;
  /** Set while this agent's Stop waits for the server to cancel its task. */
  stop?: StopPhase;
  /** This agent's own tool lines, in start order; absent until a tool starts. */
  tools?: ToolProgressItem[];
  /** This agent's task facts, for its 'Ask for status' snapshot. */
  facts?: TaskFacts;
  /** This agent's live step status; when absent the row falls back to `facts.status`. */
  status?: AliveStatus;
  /** The agents this member delegated to from this room and still waits on. */
  delegates?: DelegateView[];
}

/** Props of AgentPlaceholderRow. */
interface PlaceholderRowProps {
  item: AgentPlaceholder;
  /** Stops waiting for this agent's task. */
  onCancelTask?: (taskId: string) => void;
  /** Reads this agent's task status from the server. */
  onAskStatus?: (taskId: string) => Promise<TaskStatusResponse>;
  /** Opens an agent's chat at a message (a delegate's chat). */
  onOpenChat?: (link: AgentChatLink) => void;
}

function delegatesOf(
  sources: DelegateSources,
  sent: ReadonlySet<string>,
  agents: Pick<Agent, 'id' | 'handle'>[],
  memberId: string,
): DelegateView[] {
  return Object.entries(sources.workingFor).flatMap(([agentId, work]) => {
    const agent = agents.find((candidate) => candidate.id === agentId);
    if (!agent || work.senderAgentId !== memberId || !sent.has(work.messageId)) return [];
    const { step, lastAt } = sources.taskTraces[work.taskId] ?? {};
    const link = { agentId, threadId: work.threadId, messageId: work.messageId };
    return [{ agent, step, lastAt, link }];
  });
}

/**
 * Adds to each member's placeholder the agents it delegated to from this room and that still
 * work: a delegation row of the room names the message, the rail's working-for tracker the
 * delegate's task, and the task traces its step and latest event. A delegate whose task ended,
 * also by being cancelled with its parent, is no longer working for anyone and drops out.
 * @param items - the room's placeholders.
 * @param turns - the room's turns, where its delegation rows are.
 * @param agents - the user's agents.
 * @param sources - the rail's trackers; without them the placeholders stay as they are.
 * @returns the placeholders, the ones with delegates replaced.
 */
export function withDelegates(
  items: AgentPlaceholder[],
  turns: Turn[],
  agents: Pick<Agent, 'id' | 'handle'>[],
  sources: DelegateSources | undefined,
): AgentPlaceholder[] {
  if (!sources) return items;
  const sent = new Set(turns.filter((turn) => turn.kind === 'delegation').map((turn) => turn.id));
  return items.map((item) => {
    const delegates = delegatesOf(sources, sent, agents, item.agent.id);
    return delegates.length > 0 ? { ...item, delegates } : item;
  });
}

const TICK_MS = 1000;
const ticking = new Set<(now: number) => void>();
let ticker: number | undefined;

/** One interval for every age on screen: it runs while any age is shown, and stops after the last. */
function onTick(listener: (now: number) => void): () => void {
  ticking.add(listener);
  ticker ??= window.setInterval(() => {
    const now = Date.now();
    ticking.forEach((each) => each(now));
  }, TICK_MS);
  return () => {
    ticking.delete(listener);
    if (ticking.size > 0) return;
    window.clearInterval(ticker);
    ticker = undefined;
  };
}

function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => onTick(setNow), []);
  return now;
}

/** 'Last activity 12 s ago.'; it ticks, so it is kept out of any live region. */
function LastActivity({ lastAt }: { lastAt?: string }) {
  const age = since(lastAt, useNow());
  if (age === undefined) return null;
  return (
    <span className="pending-age">
      Last activity <time dateTime={lastAt}>{age}</time> ago.
    </span>
  );
}

function DelegateLine(props: {
  delegate: DelegateView;
  onOpenChat?: (link: AgentChatLink) => void;
}) {
  const { delegate, onOpenChat } = props;
  const handle = formatHandle(delegate.agent.handle);
  return (
    <p className="pending-text pending-delegate">
      <span>{`Waiting on ${handle}: ${delegate.step ?? 'thinking'}.`}</span>{' '}
      <LastActivity lastAt={delegate.lastAt} />
      {onOpenChat && (
        <button type="button" className="pending-link" onClick={() => onOpenChat(delegate.link)}>
          View {handle}&apos;s chat
        </button>
      )}
    </p>
  );
}

/** While a member works: the delegates it waits on, else when its own task last did anything. */
function WorkLines({ item, onOpenChat }: Pick<PlaceholderRowProps, 'item' | 'onOpenChat'>) {
  if (item.stop || (item.phase !== 'thinking' && item.phase !== 'still')) return null;
  if (item.delegates?.length) {
    return item.delegates.map((delegate) => (
      <DelegateLine key={delegate.agent.id} delegate={delegate} onOpenChat={onOpenChat} />
    ));
  }
  const lastAt = item.facts?.lastAt ?? item.facts?.startedAt;
  if (!lastAt) return null;
  return (
    <p className="pending-text">
      <LastActivity lastAt={lastAt} />
    </p>
  );
}

function StalledRow({ item, onStop }: { item: AgentPlaceholder; onStop?: () => void }) {
  const [at] = useState(() => new Date().toISOString());
  return (
    <FailureCard
      kind="stalled"
      details={{ reason: 'stalled', at, taskId: item.taskId }}
      agent={item.agent}
      retryCount={0}
      onStop={onStop}
    />
  );
}

/**
 * One woken agent's row while its task is pending: its own typing indicator, 'Still working…',
 * approval wait or (stalled) failure card. Only the Stop of its own task is offered; once asked
 * for, the row says 'Stopping…' until the server cancels that task. While it works, the row says
 * which delegates it waits on and when anything last happened.
 * @param props - the agent's placeholder, the cancel handler and the chat opener.
 * @returns the row.
 */
export function AgentPlaceholderRow(props: PlaceholderRowProps) {
  const { item, onCancelTask, onAskStatus } = props;
  const stop = onCancelTask ? () => onCancelTask(item.taskId) : undefined;
  if (item.phase === 'stalled' && !item.stop) return <StalledRow item={item} onStop={stop} />;
  const { phase, pausedSince, facts } = item;
  const status = item.status ?? facts?.status;
  return (
    <PendingRow
      agent={item.agent}
      pending={{
        phase,
        retryCount: 0,
        stop: item.stop,
        pausedSince,
        tools: item.tools,
        facts,
        status,
      }}
      onCancel={stop}
      taskId={item.taskId}
      onAskStatus={onAskStatus}
      extra={<WorkLines item={item} onOpenChat={props.onOpenChat} />}
    />
  );
}
