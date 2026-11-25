import { AGENT_REPLY_VIA_ROUTINE_DELIVERY } from '@magnet/runtime-contracts';
import type { ApiEvent } from '../api';
import { TYPE_POLICY_DECISION, applyBlocked, blockedOf } from './blockedEvents';
import type { ChatState, LessonUse, RoutineLink, TaskExtras, TaskVerdict, Turn } from './chatTypes';

const TYPE_LESSON_SERVED = 'brain.lesson_served';
const TYPE_TASK_FEEDBACK = 'task.feedback';

/** Re-exported for the failure turn, which carries its task's blocked calls like a reply turn. */
export { blockedOf };

type Payload = Record<string, unknown>;

function str(payload: Payload, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function parseLesson(payload: Payload): LessonUse | undefined {
  const { workedCount } = payload;
  const lessonId = str(payload, 'lessonId');
  const servedId = str(payload, 'servedId');
  const title = str(payload, 'title');
  if (!lessonId || !servedId || !title) return undefined;
  if (typeof workedCount !== 'number' || !Number.isInteger(workedCount) || workedCount < 0) {
    return undefined;
  }
  return { lessonId, servedId, title, workedCount };
}

/** The routine of a delivered post; undefined on any other reply or a malformed routine. */
function parseRoutine(payload: Payload): RoutineLink | undefined {
  const { routine } = payload;
  if (payload.via !== AGENT_REPLY_VIA_ROUTINE_DELIVERY) return undefined;
  if (typeof routine !== 'object' || routine === null) return undefined;
  const fields = routine as Payload;
  const link = {
    id: str(fields, 'id'),
    name: str(fields, 'name'),
    runThreadId: str(fields, 'runThreadId'),
    replyEventId: str(fields, 'replyEventId'),
  };
  return Object.values(link).every(Boolean) ? link : undefined;
}

function parseVerdict(value: unknown): TaskVerdict | undefined {
  return value === 'up' || value === 'down' ? value : undefined;
}

function nextExtras(type: string, payload: Payload, prior: TaskExtras): TaskExtras {
  if (type === TYPE_TASK_FEEDBACK) {
    const verdict = parseVerdict(payload.verdict);
    return verdict ? { ...prior, verdict } : prior;
  }
  const lesson = parseLesson(payload);
  const lessons = prior.lessons ?? [];
  if (!lesson || lessons.some((used) => used.servedId === lesson.servedId)) return prior;
  return { ...prior, lessons: [...lessons, lesson] };
}

/**
 * A brain.lesson_served or task.feedback event: marks the task's reply turn, now or once it
 * exists. Malformed or foreign events change nothing.
 * @param state - current state.
 * @param event - the event.
 * @param threadId - the thread shown.
 */
function applyLessonEvent(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const taskId = str(event.payload, 'taskId');
  if (!taskId || str(event.payload, 'threadId') !== threadId) return state;
  const prior = state.extras?.[taskId] ?? {};
  const extras = nextExtras(event.type, event.payload, prior);
  if (extras === prior) return state;
  const turns = state.turns.map((turn) =>
    turn.role === 'agent' && turn.taskId === taskId ? { ...turn, ...extras } : turn,
  );
  return { ...state, turns, extras: { ...state.extras, [taskId]: extras } };
}

/**
 * Marks a task finished (task.completed), now on its reply turns or once they exist.
 * @param state - current state.
 * @param taskId - the completed task.
 */
export function finish(state: ChatState, taskId: string): ChatState {
  const prior = state.extras?.[taskId] ?? {};
  if (!taskId || prior.finished) return state;
  const extras = { ...prior, finished: true };
  const turns = state.turns.map((turn) =>
    turn.role === 'agent' && turn.taskId === taskId ? { ...turn, finished: true } : turn,
  );
  return { ...state, turns, extras: { ...state.extras, [taskId]: extras } };
}

/** The events that mark a task's reply turn (lessons, feedback, judge blocks), by type. */
export const LESSON_EVENTS: ReadonlyMap<string, typeof applyLessonEvent> = new Map([
  [TYPE_LESSON_SERVED, applyLessonEvent],
  [TYPE_TASK_FEEDBACK, applyLessonEvent],
  [TYPE_POLICY_DECISION, applyBlocked],
]);

/**
 * The turn an agent.reply event adds, with the lessons, verdict and finished flag its task already
 * has, and the routine of a delivered post.
 * @param state - current state.
 * @param event - the agent.reply event.
 */
export function replyTurn(state: ChatState, event: ApiEvent): Turn {
  const { payload } = event;
  const taskId = str(payload, 'taskId');
  const turn: Turn = { id: event.id, role: 'agent', text: str(payload, 'text') };
  turn.agentId = str(payload, 'agentId');
  if (taskId) Object.assign(turn, { taskId }, state.extras?.[taskId]);
  if (event.occurred_at) turn.at = event.occurred_at;
  if (payload.origin !== undefined) turn.origin = payload.origin;
  const routine = parseRoutine(payload);
  if (routine) turn.routine = routine;
  return turn;
}
