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

function targetOf(payload: Payload): ToolTarget | undefined {
  const target = payload['target'];
  if (typeof target !== 'object' || target === null) return undefined;
  const { kind, value } = target as Payload;
  if (!isTargetKind(kind) || typeof value !== 'string' || value === '') return undefined;
  return { kind, value };
}

const OUTCOME_STATES = new Map<string, ToolState>([
  ['ok', 'done'],
  ['denied', 'denied'],
  ['expired', 'expired'],
  ['cancelled', 'stopped'],
]);

const LIVE_STATES = new Set<ToolState>(['running', 'waiting']);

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

function putLine(state: ChatState, taskId: string, item: ToolProgressItem): ChatState {
  const tools = state.toolProgress?.[taskId] ?? [];
  const known = tools.some((tool) => tool.requestId === item.requestId);
  const next = known
    ? tools.map((tool) => (tool.requestId === item.requestId ? item : tool))
    : [...tools, item];
  return { ...state, toolProgress: { ...state.toolProgress, [taskId]: next } };
}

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

function endedState(payload: Payload): ToolState {
  if (isControlHeldOutcome(payload)) return 'paused';
  return OUTCOME_STATES.get(str(payload, 'status')) ?? 'failed';
}

function applyOutcome(state: ChatState, taskId: string, payload: Payload): ChatState {
  const requestId = str(payload, 'requestId');
  if (!requestId) return state;
  const known = findLine(state, taskId, requestId);
  const label = known?.label ?? labelOf(payload);
  const line: ToolProgressItem = { requestId, label, state: endedState(payload) };
  return putLine(state, taskId, known?.target ? { ...line, target: known.target } : line);
}

function applyToolEvent(state: ChatState, event: ApiEvent): ChatState {
  const taskId = str(event.payload, 'taskId');
  if (!state.pending.includes(taskId)) return state;
  return event.type === TYPE_TOOL_STARTED
    ? applyStarted(state, taskId, event.payload, event.occurred_at)
    : applyOutcome(state, taskId, event.payload);
}

export const TOOL_EVENTS = new Map([
  [TYPE_TOOL_STARTED, applyToolEvent],
  [TYPE_TOOL_OUTCOME, applyToolEvent],
]);

function without<T>(map: Record<string, T>, key: string): Record<string, T> {
  const rest = { ...map };
  delete rest[key];
  return rest;
}

export function toolsCleared(state: ChatState, taskId: string): Partial<ChatState> {
  const fields: Partial<ChatState> = {};
  if (state.toolProgress?.[taskId]) fields.toolProgress = without(state.toolProgress, taskId);
  if (state.toolApprovals?.[taskId]) fields.toolApprovals = without(state.toolApprovals, taskId);
  return fields;
}

export function pausedCleared(state: ChatState, taskId: string): ChatState {
  const tools = state.toolProgress?.[taskId];
  if (!tools?.some((tool) => tool.state === 'paused')) return state;
  const kept = tools.filter((tool) => tool.state !== 'paused');
  return { ...state, toolProgress: { ...state.toolProgress, [taskId]: kept } };
}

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

function applyApproval(state: ChatState, taskId: string, requestId: string, asked: boolean) {
  if (state.toolApprovals?.[taskId]?.[requestId] === 'decided') return state;
  if (!asked)
    return setLive(mark(state, taskId, requestId, 'decided'), taskId, requestId, 'running');
  if (!findLine(state, taskId, requestId)) return mark(state, taskId, requestId, 'asked');
  return setLive(state, taskId, requestId, 'waiting');
}

export function onApproval(state: ChatState, event: ApiEvent): ChatState {
  const touched = touchTask(state, event);
  const requestId = str(event.payload, 'request_id');
  const asked = event.type === TYPE_APPROVAL_REQUESTED;
  const approved = event.type === TYPE_APPROVAL_DECIDED && event.payload['approved'] === true;
  if (!requestId || !(asked || approved)) return touched;
  return touched.pending.reduce((acc, id) => applyApproval(acc, id, requestId, asked), touched);
}
