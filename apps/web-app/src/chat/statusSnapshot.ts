import type { TaskStatusResponse } from '@magnet/api-contract';
import type { ChatState, TaskFacts } from './chatTypes';
import { toolLabel } from './toolProgress';

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;

export interface StatusSnapshot {
  asOf: string;
  body: string;
}

function ms(iso: string | undefined): number | undefined {
  const time = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(time) ? undefined : time;
}

export function formatDuration(millis: number): string {
  const seconds = Math.floor(Math.max(0, millis) / MS_PER_SECOND);
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
  if (minutes >= MINUTES_PER_HOUR) {
    return `${String(Math.floor(minutes / MINUTES_PER_HOUR))} h ${String(minutes % MINUTES_PER_HOUR)} min`;
  }
  const rest = seconds % SECONDS_PER_MINUTE;
  if (minutes > 0) {
    const mins = `${String(minutes)} min`;
    return rest === 0 ? mins : `${mins} ${String(rest)} s`;
  }
  return `${String(seconds)} s`;
}

export function since(iso: string | undefined, now: number): string | undefined {
  const at = ms(iso);
  return at === undefined ? undefined : formatDuration(now - at);
}

function stepsText(done: number, failed: number): string {
  if (done === 0 && failed === 0) return '';
  const steps = `${String(done)} ${done === 1 ? 'step' : 'steps'} done`;
  return failed > 0 ? ` ${steps}, ${String(failed)} failed.` : ` ${steps}.`;
}

function countOf(facts: TaskFacts, state: 'done' | 'failed'): number {
  return facts.tools.filter((tool) => tool.state === state).length;
}

function runningText(facts: TaskFacts, now: number): string {
  const total = since(facts.startedAt, now);
  const head = total === undefined ? 'Running.' : `Running for ${total}.`;
  const live = facts.tools.filter((tool) => tool.state === 'running');
  const current = live[live.length - 1];
  const age = current ? since(current.startedAt, now) : undefined;
  let now_: string;
  if (!current) now_ = ' Thinking, no tool running.';
  else now_ = age === undefined ? ` Now: ${current.label}.` : ` Now: ${current.label}, for ${age}.`;
  const last = since(facts.lastAt, now);
  const tail = current && last !== undefined ? ` Last activity ${last} ago.` : '';
  return `${head}${now_}${stepsText(countOf(facts, 'done'), countOf(facts, 'failed'))}${tail}`;
}

export function buildSnapshot(facts: TaskFacts, nowMs: number): StatusSnapshot {
  const asOf = new Date(nowMs).toISOString();
  const waiting = facts.tools.find((tool) => tool.state === 'waiting');
  if (waiting) return { asOf, body: `Waiting for your approval: ${waiting.label}.` };
  return { asOf, body: runningText(facts, nowMs) };
}

export function taskFacts(state: ChatState, taskId: string): TaskFacts {
  const status = state.taskStatus?.[taskId];
  return { ...state.taskTimes?.[taskId], tools: state.toolProgress?.[taskId] ?? [], status };
}

function earliest(values: (string | undefined)[], pick: 'min' | 'max'): string | undefined {
  const known = values.flatMap((value) => (ms(value) === undefined ? [] : [value as string]));
  if (known.length === 0) return undefined;
  const sorted = [...known].sort((a, b) => (ms(a) ?? 0) - (ms(b) ?? 0));
  return pick === 'min' ? sorted[0] : sorted[sorted.length - 1];
}

export function pendingFacts(state: ChatState): { facts?: TaskFacts } {
  if (state.pending.length === 0) return {};
  const each = state.pending.map((id) => taskFacts(state, id));
  return {
    facts: {
      startedAt: earliest(
        each.map((f) => f.startedAt),
        'min',
      ),
      lastAt: earliest(
        each.map((f) => f.lastAt),
        'max',
      ),
      tools: each.flatMap((f) => f.tools),
    },
  };
}

export const FINISHED_TEXT = "That task just finished. The agent's reply is below.";
export const STATUS_FAILED_TEXT = "Couldn't get the status. Try again.";

function nowPart(res: TaskStatusResponse, asOf: number): string {
  const { current } = res;
  if (!current) return '';
  const label = toolLabel(current.toolRef, current.action);
  const age = since(current.startedAt, asOf);
  return age === undefined ? ` Now: ${label}.` : ` Now: ${label}, for ${age}.`;
}

function serverRunning(res: TaskStatusResponse, asOf: number): string {
  const started = since(res.subject?.startedAt, asOf);
  const head = started === undefined ? 'Running.' : `Running for ${started}.`;
  const doing = res.current ? nowPart(res, asOf) : ' Thinking, no tool running.';
  const last = since(res.subject?.lastEventAt ?? undefined, asOf);
  const tail = res.current && last !== undefined ? ` Last activity ${last} ago.` : '';
  return `${head}${doing}${stepsText(res.stepsDone, res.stepsFailed)}${tail}`;
}

function questionWaitText(handle: string | undefined): string {
  return handle ? `Waiting for your answer to ${handle}'s question.` : 'Waiting for your answer.';
}

function serverQueued(res: TaskStatusResponse, asOf: number, handle: string | undefined): string {
  if (res.question) {
    const who = handle ?? 'The agent';
    return `Your message is queued. ${who} waits for your answer to its question. Yours starts when it finishes.`;
  }
  const started = since(res.subject?.startedAt, asOf);
  if (!res.subject?.visible) {
    const ago = started === undefined ? '' : ` that started ${started} ago`;
    return `The agent is busy with another task${ago}. Your message starts when it finishes.`;
  }
  const ran = started === undefined ? '' : ` has run for ${started}`;
  return `Your message is queued. The task ahead${ran}.${nowPart(res, asOf)} Yours starts when it finishes.`;
}

export function snapshotFromServer(res: TaskStatusResponse, handle?: string): StatusSnapshot {
  const asOf = ms(res.asOf) ?? Date.now();
  const stamp = new Date(asOf).toISOString();
  if (res.state === 'finished') return { asOf: stamp, body: FINISHED_TEXT };
  if (res.state === 'queued') return { asOf: stamp, body: serverQueued(res, asOf, handle) };
  if (res.question && !res.approval) return { asOf: stamp, body: questionWaitText(handle) };
  if (res.approval) {
    const label = toolLabel(res.approval.toolRef, res.approval.action);
    return { asOf: stamp, body: `Waiting for your approval: ${label}.` };
  }
  return { asOf: stamp, body: serverRunning(res, asOf) };
}
