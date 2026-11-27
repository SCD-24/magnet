import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { Agent, ApiEvent, ThreadItem } from '../api';
import { isAgentMessageItem } from '../threadItem';
import type { StreamFactory } from '../stream';
import {
  ACTIVITY_SETTLE,
  SETTLE_MS,
  activityStates,
  hasDone,
  agentActivityReducer,
  initialAgentActivity,
  type ActivityAction,
  type AgentActivityState,
} from './agentActivity';
import type { AgentMarkState } from './AgentMark';
import { loadIds, saveIds, type RailIdKind } from './railPrefs';
import {
  initialWorkingFor,
  workingForReducer,
  type WorkingFor,
  type WorkingForState,
} from './workingFor';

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
  /** What each busy agent is doing, by agent id: thinking, working, waiting, then done for a few seconds or blocked until its next task or until its chat has been open a few seconds. Idle agents are absent. */
  activity: Readonly<Record<string, AgentMarkState>>;
  hide: (id: string) => void;
  /** Shows a hidden agent in the rail again. */
  unhide: (id: string) => void;
  markRead: (id: string) => void;
}

type IdSet = ReadonlySet<string>;
type SetIds = Dispatch<SetStateAction<IdSet>>;

const noop = (): void => undefined;

/** Action that forgets all working-for state, because stream events may have been missed. */
const RESET = 'reset';
type WorkAction = ThreadItem | typeof RESET;

function workReducer(state: WorkingForState, action: WorkAction): WorkingForState {
  return action === RESET ? initialWorkingFor : workingForReducer(state, action);
}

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

/** Drops `done` a few seconds after the latest one, so that row goes still. */
function useSettle(state: AgentActivityState, feed: Dispatch<ActivityAction>): void {
  const pending = hasDone(state);
  useEffect(() => {
    if (!pending) return undefined;
    const timer = window.setTimeout(() => feed(ACTIVITY_SETTLE), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [pending, state.ended, feed]);
}

/**
 * Clears `blocked` of the open chat's agent a few seconds after it shows there: the user has
 * opened that chat, so the failure was seen. Another agent's `blocked` stays on its row.
 */
function useAcknowledge(blocked: boolean, agentId: string, feed: Dispatch<ActivityAction>): void {
  useEffect(() => {
    if (!blocked) return undefined;
    const timer = window.setTimeout(() => feed({ ack: agentId }), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [blocked, agentId, feed]);
}

/** The working-for and per-agent activity trackers, fed by one function. */
function useTracking(selectedId: string) {
  const [work, feedWork] = useReducer(workReducer, initialWorkingFor);
  const [activity, feedActivity] = useReducer(agentActivityReducer, initialAgentActivity);
  useSettle(activity, feedActivity);
  useAcknowledge(activity.ended[selectedId] === 'blocked', selectedId, feedActivity);
  const feed = useCallback(
    (action: WorkAction) => {
      feedWork(action);
      feedActivity(action);
    },
    [feedWork, feedActivity],
  );
  const states = useMemo(() => activityStates(activity), [activity]);
  return { feed, workingFor: work.active, activity: states };
}

function useRailStream(
  opts: RailStateOptions,
  setUnread: SetIds,
  feed: Dispatch<WorkAction>,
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
      feed(event);
      if (isAgentMessageItem(event) || event.type === 'agent_message') return;
      const id = replyAgentId(event);
      const { agents: known, selectedId: current } = latest.current;
      if (event.type !== AGENT_REPLY_EVENT || id === null || id === current) return;
      if (known.some((agent) => agent.id === id)) setUnread((prev) => withId(prev, id));
    };
    // Events missed across a gap (resync, or a reconnect that could not resume) would leave
    // stale statuses behind, so the working-for state is dropped and rebuilt from new events.
    const onReconnect = (): void => feed(RESET);
    return stream({ onEvent, onAuthError: noop, onReconnect });
  }, [stream, setUnread, feed]);
}

/**
 * Client-only hidden and unread flags per agent, persisted per user in localStorage. An agent
 * becomes unread when it replies while another agent is selected, and read when selected. Also
 * tracks which agents are working for another agent and what each agent is doing (`activity`),
 * from the same stream subscription; that
 * tracking is reset when the stream reports that events may have been missed.
 * @param opts - agents, selected id, stream factory and the storage scope.
 * @returns the hidden and unread id sets, the working-for map and the hide / unhide / mark-read actions.
 */
export function useRailState(opts: RailStateOptions): RailState {
  const { scope, selectedId } = opts;
  const [hiddenIds, setHidden] = usePersistedIds('hidden', scope);
  const [unreadIds, setUnread] = usePersistedIds('unread', scope);
  const tracking = useTracking(selectedId);
  useRailStream(opts, setUnread, tracking.feed);
  useEffect(() => setUnread((prev) => withoutId(prev, selectedId)), [selectedId, setUnread]);
  const hide = useCallback((id: string) => setHidden((prev) => withId(prev, id)), [setHidden]);
  const unhide = useCallback((id: string) => setHidden((prev) => withoutId(prev, id)), [setHidden]);
  const markRead = useCallback(
    (id: string) => setUnread((prev) => withoutId(prev, id)),
    [setUnread],
  );
  return {
    hiddenIds,
    unreadIds,
    workingFor: tracking.workingFor,
    activity: tracking.activity,
    hide,
    unhide,
    markRead,
  };
}
