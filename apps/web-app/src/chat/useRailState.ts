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

export const AGENT_REPLY_EVENT = 'agent.reply';

export interface RailStateOptions {
  agents: Agent[];
  selectedId: string;
  inRoom?: boolean;
  stream: StreamFactory;
  scope: string;
}

export interface RailState {
  hiddenIds: ReadonlySet<string>;
  unreadIds: ReadonlySet<string>;
  workingFor: Readonly<Record<string, WorkingFor>>;
  activity: Readonly<Record<string, AgentMarkState>>;
  taskTraces: TaskTraces;
  hide: (id: string) => void;
  unhide: (id: string) => void;
  markRead: (id: string) => void;
  dismissBlocked: (id: string) => void;
}

type IdSet = ReadonlySet<string>;
type SetIds = Dispatch<SetStateAction<IdSet>>;

const noop = (): void => undefined;
const NO_TRACES: TaskTraces = {};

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

function useSettle(ended: object, feed: Dispatch<ActivityAction>): void {
  useEffect(() => {
    if (!Object.values(ended).includes('done')) return undefined;
    const timer = window.setTimeout(() => feed(ACTIVITY_SETTLE), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [ended, feed]);
}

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
  useLayoutEffect(() => {
    const onEvent = (event: ThreadItem): void => {
      feed(event);
      if (isAgentMessageItem(event) || event.type === 'agent_message') return;
      const id = replyAgentId(event);
      const { agents: known, selectedId: current } = latest.current;
      if (event.type !== AGENT_REPLY_EVENT || id === null || id === current) return;
      if (known.some((agent) => agent.id === id)) setUnread((prev) => withId(prev, id));
    };
    const onReconnect = (): void => feed(RESET);
    return stream({ onEvent, onAuthError: noop, onReconnect });
  }, [stream, setUnread, feed]);
}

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
