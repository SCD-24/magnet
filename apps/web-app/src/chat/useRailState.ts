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
  agentActivityReducer,
  initialAgentActivity,
  taskTraceReducer,
  type ActivityAction,
  type TaskTraces,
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
  /** True while a room is shown instead of the selected agent's chat. */
  inRoom?: boolean;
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
  /** What each busy agent is doing, by agent id: thinking, working, waiting, then done for a few seconds or blocked until selected or its next task. Idle agents are absent. */
  activity: Readonly<Record<string, AgentMarkState>>;
  /** What each running task is doing and when it last did anything, by task id. */
  taskTraces: TaskTraces;
  hide: (id: string) => void;
  /** Shows a hidden agent in the rail again. */
  unhide: (id: string) => void;
  markRead: (id: string) => void;
  /** Drops the agent's `blocked`, because the user selected it. */
  dismissBlocked: (id: string) => void;
}

type IdSet = ReadonlySet<string>;
type SetIds = Dispatch<SetStateAction<IdSet>>;

const noop = (): void => undefined;
const NO_TRACES: TaskTraces = {};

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

/** Drops `done` a few seconds after the latest task end, so those rows go still. */
function useSettle(ended: object, feed: Dispatch<ActivityAction>): void {
  useEffect(() => {
    if (!Object.values(ended).includes('done')) return undefined;
    const timer = window.setTimeout(() => feed(ACTIVITY_SETTLE), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [ended, feed]);
}

/**
 * The working-for and per-agent activity trackers, fed by one function. A change of the shown
 * agent (empty while none is shown) drops that agent's `blocked`, as does `dismissBlocked`; one
 * that fails while already shown keeps it.
 */
function useTracking(shownId: string) {
  const [work, feedWork] = useReducer(workReducer, initialWorkingFor);
  const [activity, feedActivity] = useReducer(agentActivityReducer, initialAgentActivity);
  const [taskTraces, feedTraces] = useReducer(taskTraceReducer, NO_TRACES);
  useSettle(activity.ended, feedActivity);
  const dismissBlocked = useCallback((id: string) => feedActivity({ selectedAgentId: id }), []);
  useEffect(() => dismissBlocked(shownId), [shownId, dismissBlocked]);
  const feed = useCallback(
    (action: WorkAction) => {
      feedWork(action);
      feedActivity(action);
      feedTraces(action);
    },
    [feedWork, feedActivity, feedTraces],
  );
  const states = useMemo(() => activityStates(activity), [activity]);
  return { feed, workingFor: work.active, activity: states, taskTraces, dismissBlocked };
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
 * @returns the hidden and unread id sets, the working-for and activity maps and the rail actions.
 */
export function useRailState(opts: RailStateOptions): RailState {
  const { scope, selectedId } = opts;
  const [hiddenIds, setHidden] = usePersistedIds('hidden', scope);
  const [unreadIds, setUnread] = usePersistedIds('unread', scope);
  const { feed, ...tracked } = useTracking(opts.inRoom ? '' : selectedId);
  useRailStream(opts, setUnread, feed);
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
    ...tracked,
    hide,
    unhide,
    markRead,
  };
}
