import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { Agent, ApiEvent, ThreadItem } from '../api';
import { isAgentMessageItem } from '../threadItem';
import type { StreamFactory } from '../stream';
import { loadIds, saveIds, type RailIdKind } from './railPrefs';
import { initialWorkingFor, workingForReducer, type WorkingFor } from './workingFor';

/** Stream event type of an agent reply; mirrors TYPE_AGENT_REPLY in chat/chatState.ts. */
export const AGENT_REPLY_EVENT = 'agent.reply';

/** Inputs of useRailState. */
export interface RailStateOptions {
  agents: Agent[];
  selectedId: string;
  stream: StreamFactory;
  /** Whose preferences these are (the username); keys the localStorage entries. */
  scope: string;
}

/** Hidden and unread flags of the agent rail. */
export interface RailState {
  hiddenIds: ReadonlySet<string>;
  unreadIds: ReadonlySet<string>;
  /** Agents working for another agent right now, by agent id. */
  workingFor: Readonly<Record<string, WorkingFor>>;
  hide: (id: string) => void;
  markRead: (id: string) => void;
}

type IdSet = ReadonlySet<string>;
type SetIds = Dispatch<SetStateAction<IdSet>>;

const noop = (): void => undefined;

function withId(set: IdSet, id: string): IdSet {
  return set.has(id) ? set : new Set(set).add(id);
}

function withoutId(set: IdSet, id: string): IdSet {
  if (!set.has(id)) return set;
  const next = new Set(set);
  next.delete(id);
  return next;
}

function replyAgentId(event: ApiEvent): string | null {
  const fromPayload = event.payload.agentId;
  if (typeof fromPayload === 'string' && fromPayload !== '') return fromPayload;
  return event.agent_id ?? null;
}

function usePersistedIds(kind: RailIdKind, scope: string): [IdSet, SetIds] {
  const [ids, setIds] = useState<IdSet>(() => new Set(loadIds(kind, scope)));
  useEffect(() => saveIds(kind, scope, [...ids]), [kind, scope, ids]);
  return [ids, setIds];
}

function useRailStream(
  opts: RailStateOptions,
  setUnread: SetIds,
  feedWork: Dispatch<ThreadItem>,
): void {
  const { agents, selectedId, stream } = opts;
  const latest = useRef({ agents, selectedId });
  useEffect(() => {
    latest.current = { agents, selectedId };
  });
  // Layout effect: subscribe before the conversation's own (passive) stream subscription so the
  // chat stays the most recent handler registered with the stream factory.
  useLayoutEffect(() => {
    const onEvent = (event: ThreadItem): void => {
      feedWork(event);
      if (isAgentMessageItem(event) || event.type === 'agent_message') return;
      const id = replyAgentId(event);
      const { agents: known, selectedId: current } = latest.current;
      if (event.type !== AGENT_REPLY_EVENT || id === null || id === current) return;
      if (known.some((agent) => agent.id === id)) setUnread((prev) => withId(prev, id));
    };
    return stream({ onEvent, onAuthError: noop, onReconnect: noop });
  }, [stream, setUnread, feedWork]);
}

/**
 * Client-only hidden and unread flags per agent, persisted per user in localStorage. An agent
 * becomes unread when it replies while another agent is selected, and read when selected. Also
 * tracks which agents are working for another agent, from the same stream subscription.
 * @param opts - agents, selected id, stream factory and the storage scope.
 * @returns the hidden and unread id sets, the working-for map and the hide / mark-read actions.
 */
export function useRailState(opts: RailStateOptions): RailState {
  const { scope, selectedId } = opts;
  const [hiddenIds, setHidden] = usePersistedIds('hidden', scope);
  const [unreadIds, setUnread] = usePersistedIds('unread', scope);
  const [work, feedWork] = useReducer(workingForReducer, initialWorkingFor);
  useRailStream(opts, setUnread, feedWork);
  useEffect(() => setUnread((prev) => withoutId(prev, selectedId)), [selectedId, setUnread]);
  const hide = useCallback((id: string) => setHidden((prev) => withId(prev, id)), [setHidden]);
  const markRead = useCallback(
    (id: string) => setUnread((prev) => withoutId(prev, id)),
    [setUnread],
  );
  return { hiddenIds, unreadIds, workingFor: work.active, hide, markRead };
}
