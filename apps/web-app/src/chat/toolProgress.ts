import { isControlHeldOutcome, type ToolTarget } from '@magnet/runtime-contracts';
import type { ApiEvent } from '../api';
import type { ChatState, ToolProgressItem, ToolState } from './chatTypes';
import { touchTask } from './taskClocks';

const TYPE_TOOL_STARTED = 'tool.started';
const TYPE_TOOL_OUTCOME = 'tool.outcome';
const TYPE_APPROVAL_REQUESTED = 'approval.requested';
const TYPE_APPROVAL_DECIDED = 'approval.decided';

type Payload = Record<string, unknown>;

function str(payload: Payload, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

/** Noun labels ('<label> — <state>') by tool name, then action ('' is the tool's fallback). */
const LABELS: Record<string, Record<string, string>> = {
  shell: { '': 'Command' },
  computer: {
    screenshot: 'Screenshot',
    exec: 'Command',
    exec_root: 'Command',
    start_program: 'Command',
    run_job: 'Command',
    read_page: 'Web page',
    '': 'Computer action',
  },
  web_fetch: { '': 'Web page fetch' },
  web_search: { '': 'Web search' },
  resolve_link: { '': 'Link lookup' },
  files: { write: 'File edit', edit: 'File edit', create: 'File edit', '': 'File read' },
  http: { '': 'Web page fetch' },
  ask_user: { '': 'Question' },
};

/** Kinds a tool.started target may carry (the contract's ToolTarget kinds). */
const TARGET_KINDS = new Set<string>([
  'path',
  'url',
  'command',
  'point',
  'keys',
  'text_length',
  'query',
  'scroll',
]);

function isTargetKind(kind: unknown): kind is ToolTarget['kind'] {
  return typeof kind === 'string' && TARGET_KINDS.has(kind);
}

/**
 * The target a tool.started payload carries, when it is well formed: an object with a known kind
 * and a non-empty string value. Anything else reads as no target; this never throws.
 * @param payload - the tool.started payload.
 * @returns the target, or undefined.
 */
function targetOf(payload: Payload): ToolTarget | undefined {
  const target = payload['target'];
  if (typeof target !== 'object' || target === null) return undefined;
  const { kind, value } = target as Payload;
  if (!isTargetKind(kind) || typeof value !== 'string' || value === '') return undefined;
  return { kind, value };
}

/** Line state by tool.outcome status; any other status (error, blocked, unknown) is failed. */
const OUTCOME_STATES = new Map<string, ToolState>([
  ['ok', 'done'],
  ['denied', 'denied'],
  ['expired', 'expired'],
  ['cancelled', 'stopped'],
]);

const LIVE_STATES = new Set<ToolState>(['running', 'waiting']);

/**
 * Human-readable noun label of a tool call, from its tool ref ('computer@1:click', 'http.get') and
 * action. Unknown tools read '<name> tool'.
 * @param toolRef - the tool ref of the call.
 * @param action - the action of the call.
 * @returns the label.
 */
export function toolLabel(toolRef: string, action: string): string {
  const base = toolRef.split(/[@:]/)[0];
  const known = LABELS[base] ?? LABELS[base.split('.')[0]];
  if (known) return known[action] ?? known[''];
  const name = base.replace(/^magnet\./, '').replace(/[._-]+/g, ' ');
  return `${name} tool`;
}

function labelOf(payload: Payload): string {
  return toolLabel(str(payload, 'toolRef'), str(payload, 'action'));
}

function findLine(state: ChatState, taskId: string, requestId: string) {
  return state.toolProgress?.[taskId]?.find((tool) => tool.requestId === requestId);
}

/** Replaces the line of the item's request id, or appends it in start order. */
function putLine(state: ChatState, taskId: string, item: ToolProgressItem): ChatState {
  const tools = state.toolProgress?.[taskId] ?? [];
  const known = tools.some((tool) => tool.requestId === item.requestId);
  const next = known
    ? tools.map((tool) => (tool.requestId === item.requestId ? item : tool))
    : [...tools, item];
  return { ...state, toolProgress: { ...state.toolProgress, [taskId]: next } };
}

/**
 * A start adds a running line (waiting when its approval came first); a repeat start (retry, replay)
 * leaves its line as it is, except that it gives a line still without a target the start's target.
 */
function applyStarted(state: ChatState, taskId: string, payload: Payload, at?: string): ChatState {
  const requestId = str(payload, 'requestId');
  if (!requestId) return state;
  const target = targetOf(payload);
  const known = findLine(state, taskId, requestId);
  if (known) {
    return target && !known.target ? putLine(state, taskId, { ...known, target }) : state;
  }
  const asked = state.toolApprovals?.[taskId]?.[requestId] === 'asked';
  const lineState = asked ? 'waiting' : 'running';
  const line: ToolProgressItem = {
    requestId,
    label: labelOf(payload),
    state: lineState,
    ...(target ? { target } : {}),
  };
  return putLine(state, taskId, at ? { ...line, startedAt: at } : line);
}

/** Ended state of an outcome: paused when the user held the desktop, else by its status. */
function endedState(payload: Payload): ToolState {
  if (isControlHeldOutcome(payload)) return 'paused';
  return OUTCOME_STATES.get(str(payload, 'status')) ?? 'failed';
}

/** An outcome ends its line, keeping its label and target; one that overtook its start adds the line already ended. */
function applyOutcome(state: ChatState, taskId: string, payload: Payload): ChatState {
  const requestId = str(payload, 'requestId');
  if (!requestId) return state;
  const known = findLine(state, taskId, requestId);
  const label = known?.label ?? labelOf(payload);
  const line: ToolProgressItem = { requestId, label, state: endedState(payload) };
  return putLine(state, taskId, known?.target ? { ...line, target: known.target } : line);
}

/**
 * A tool.started or tool.outcome event of a pending task of this thread. Events of other tasks
 * change nothing.
 * @param state - current state.
 * @param event - the event.
 */
function applyToolEvent(state: ChatState, event: ApiEvent): ChatState {
  const taskId = str(event.payload, 'taskId');
  if (!state.pending.includes(taskId)) return state;
  return event.type === TYPE_TOOL_STARTED
    ? applyStarted(state, taskId, event.payload, event.occurred_at)
    : applyOutcome(state, taskId, event.payload);
}

/** Tool events, merged into chatState's map of extra event handlers. */
export const TOOL_EVENTS = new Map([
  [TYPE_TOOL_STARTED, applyToolEvent],
  [TYPE_TOOL_OUTCOME, applyToolEvent],
]);

function without<T>(map: Record<string, T>, key: string): Record<string, T> {
  const rest = { ...map };
  delete rest[key];
  return rest;
}

/**
 * Drops a finished task's tool lines (reply, failure, completion or cancel).
 * @param state - current state.
 * @param taskId - the task that ended.
 * @returns the state fields to merge.
 */
export function toolsCleared(state: ChatState, taskId: string): Partial<ChatState> {
  const fields: Partial<ChatState> = {};
  if (state.toolProgress?.[taskId]) fields.toolProgress = without(state.toolProgress, taskId);
  if (state.toolApprovals?.[taskId]) fields.toolApprovals = without(state.toolApprovals, taskId);
  return fields;
}

/**
 * Drops one task's paused tool lines (control went back to the agent); other lines stay.
 * @param state - current state.
 * @param taskId - the task whose paused lines go.
 * @returns the next state.
 */
export function pausedCleared(state: ChatState, taskId: string): ChatState {
  const tools = state.toolProgress?.[taskId];
  if (!tools?.some((tool) => tool.state === 'paused')) return state;
  const kept = tools.filter((tool) => tool.state !== 'paused');
  return { ...state, toolProgress: { ...state.toolProgress, [taskId]: kept } };
}

/**
 * The tool lines of the pending tasks, in task then start order, for the pending view.
 * @param state - current state.
 * @returns `{ tools }` when any tool started, else nothing.
 */
export function pendingTools(state: ChatState): { tools?: ToolProgressItem[] } {
  const tools = state.pending.flatMap((id) => state.toolProgress?.[id] ?? []);
  return tools.length > 0 ? { tools } : {};
}

function setLive(state: ChatState, taskId: string, requestId: string, next: ToolState): ChatState {
  const line = findLine(state, taskId, requestId);
  if (!line || !LIVE_STATES.has(line.state) || line.state === next) return state;
  return putLine(state, taskId, { ...line, state: next });
}

function mark(state: ChatState, taskId: string, requestId: string, to: 'asked' | 'decided') {
  const task = { ...state.toolApprovals?.[taskId], [requestId]: to };
  return { ...state, toolApprovals: { ...state.toolApprovals, [taskId]: task } };
}

/** An ask waits its line, or is remembered for a start still to come; a decided one is final. */
function applyApproval(state: ChatState, taskId: string, requestId: string, asked: boolean) {
  if (state.toolApprovals?.[taskId]?.[requestId] === 'decided') return state;
  if (!asked)
    return setLive(mark(state, taskId, requestId, 'decided'), taskId, requestId, 'running');
  if (!findLine(state, taskId, requestId)) return mark(state, taskId, requestId, 'asked');
  return setLive(state, taskId, requestId, 'waiting');
}

/**
 * An approval event of the stream: restarts its task's clock and, when it names the request id of
 * a tool call (the Guard's approval.requested and approval.decided carry the tool call's
 * request_id), shows that tool's line waiting for approval, or running again once approved. An
 * ask that comes before the tool's start, or after its approval, is remembered or ignored
 * accordingly. A denial or expiry is left to the call's tool.outcome; an ended line never changes.
 * @param state - current state.
 * @param event - the approval event.
 * @returns the next state.
 */
export function onApproval(state: ChatState, event: ApiEvent): ChatState {
  const touched = touchTask(state, event);
  const requestId = str(event.payload, 'request_id');
  const asked = event.type === TYPE_APPROVAL_REQUESTED;
  const approved = event.type === TYPE_APPROVAL_DECIDED && event.payload['approved'] === true;
  if (!requestId || !(asked || approved)) return touched;
  return touched.pending.reduce((acc, id) => applyApproval(acc, id, requestId, asked), touched);
}
