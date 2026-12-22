import type { TaskStatusResponse } from '@magnet/api-contract';
import { useEffect, useRef, useState } from 'react';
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

export interface DelegateView {
  agent: Pick<Agent, 'id' | 'handle'>;
  step?: string;
  lastAt?: string;
  link: AgentChatLink;
}

export interface DelegateSources {
  workingFor: Readonly<Record<string, WorkingFor>>;
  taskTraces: TaskTraces;
}

export interface AgentPlaceholder {
  taskId: string;
  agent: Pick<Agent, 'id' | 'handle'>;
  phase: PendingView['phase'];
  pausedSince?: string;
  stop?: StopPhase;
  tools?: ToolProgressItem[];
  facts?: TaskFacts;
  status?: AliveStatus;
  delegates?: DelegateView[];
}

interface PlaceholderRowProps {
  item: AgentPlaceholder;
  onCancelTask?: (taskId: string) => void;
  onAskStatus?: (taskId: string) => Promise<TaskStatusResponse>;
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
let visibilityBound = false;

function broadcast(): void {
  const now = Date.now();
  ticking.forEach((each) => each(now));
}

function stopTicker(): void {
  if (ticker === undefined) return;
  window.clearInterval(ticker);
  ticker = undefined;
}

function startTicker(): void {
  if (ticker !== undefined || ticking.size === 0 || document.hidden) return;
  ticker = window.setInterval(broadcast, TICK_MS);
}

function onVisibility(): void {
  if (document.hidden) stopTicker();
  else {
    broadcast();
    startTicker();
  }
}

function onTick(listener: (now: number) => void): () => void {
  if (!visibilityBound) {
    visibilityBound = true;
    document.addEventListener('visibilitychange', onVisibility);
  }
  ticking.add(listener);
  startTicker();
  return () => {
    ticking.delete(listener);
    if (ticking.size === 0) stopTicker();
  };
}

function writeTime(el: HTMLTimeElement | null, text: string): void {
  if (!el) return;
  if (el.firstChild?.nodeType === Node.TEXT_NODE) el.firstChild.nodeValue = text;
  else el.textContent = text;
}

function LastActivity({ lastAt }: { lastAt?: string }) {
  const timeRef = useRef<HTMLTimeElement>(null);
  const initial = since(lastAt, Date.now());
  const shown = useRef(initial);
  shown.current = initial;
  useEffect(() => {
    if (initial === undefined) return undefined;
    return onTick((now) => {
      const next = since(lastAt, now);
      if (next === undefined || next === shown.current) return;
      shown.current = next;
      writeTime(timeRef.current, next);
    });
  }, [lastAt, initial]);
  if (initial === undefined) return null;
  return (
    <span className="pending-age">
      Last activity{' '}
      <time ref={timeRef} dateTime={lastAt}>
        {initial}
      </time>{' '}
      ago.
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
