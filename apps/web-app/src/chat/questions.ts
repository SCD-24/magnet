import { useCallback, useEffect, useMemo, useReducer, type Dispatch } from 'react';
import { ApiError, HTTP_FORBIDDEN, isUnauthorized, type Api, type ThreadItem } from '../api';
import type { QuestionOption, QuestionPhase } from './QuestionCard';
import type { ThreadAction } from './threadReducer';

/** Stream event types that concern a question (`question.asked`, `.answered`, `.expired`). */
export const QUESTION_EVENT_PREFIX = 'question.';
export const TYPE_QUESTION_ASKED = 'question.asked';
export const TYPE_QUESTION_ANSWERED = 'question.answered';
export const TYPE_QUESTION_EXPIRED = 'question.expired';
const MESSAGE_FORBIDDEN = 'You are not allowed to answer this question.';

/** A question an agent asked in a thread, as the `question.asked` event carries it. */
export interface PendingQuestion {
  id: string;
  threadId: string;
  agentId: string;
  question: string;
  options: QuestionOption[];
  multiple: boolean;
  /** Task that asked, when the event names it; its clock waits while the question is open. */
  taskId?: string;
}

/** UI state of one question card. */
export interface QuestionUi {
  phase: QuestionPhase;
  /** Ids chosen, once answered here or elsewhere. */
  answeredIds?: string[];
  /** Sentence for the error alert; absent shows the card's default. */
  error?: string;
}

/** Questions of a thread in the order asked, with the UI state of each. */
export interface QuestionsState {
  questions: PendingQuestion[];
  ui: Record<string, QuestionUi>;
  /** Ids settled and no longer shown (expired, gone, or answered before a reload). */
  done: string[];
}

/** Empty state. */
export const initialQuestionsState: QuestionsState = { questions: [], ui: {}, done: [] };

type Payload = Record<string, unknown>;
type QuestionItem = { type: string; payload: Payload };

function text(payload: Payload, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function parseOption(item: unknown): QuestionOption[] {
  if (typeof item !== 'object' || item === null) return [];
  const raw = item as Payload;
  const [id, label, description] = [text(raw, 'id'), text(raw, 'label'), text(raw, 'description')];
  if (!id || !label) return [];
  return [description ? { id, label, description } : { id, label }];
}

/**
 * Reads the payload of a `question.asked` event.
 * @param payload - the event payload: `{ id, threadId, agentId, question, options, multiple? }`.
 * @returns the question, or null when a field is missing or no option is usable.
 */
export function parseQuestion(payload: Payload): PendingQuestion | null {
  const [id, threadId] = [text(payload, 'id'), text(payload, 'threadId')];
  const [agentId, question] = [text(payload, 'agentId'), text(payload, 'question')];
  const raw = payload['options'];
  const options = Array.isArray(raw) ? raw.flatMap(parseOption) : [];
  if (!id || !threadId || !agentId || !question || options.length === 0) return null;
  const taskId = text(payload, 'taskId');
  const multiple = payload['multiple'] === true;
  return { id, threadId, agentId, question, options, multiple, ...(taskId ? { taskId } : {}) };
}

function known(state: QuestionsState, id: string): boolean {
  return state.questions.some((one) => one.id === id);
}

function withCard(state: QuestionsState, id: string, ui: QuestionUi): QuestionsState {
  return known(state, id) ? { ...state, ui: { ...state.ui, [id]: ui } } : state;
}

function without(state: QuestionsState, id: string): QuestionsState {
  if (state.done.includes(id)) return state;
  const ui = { ...state.ui };
  delete ui[id];
  const questions = state.questions.filter((one) => one.id !== id);
  return { questions, ui, done: [...state.done, id] };
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : [];
}

function asked(state: QuestionsState, payload: Payload, threadId: string): QuestionsState {
  const next = parseQuestion(payload);
  if (!next || next.threadId !== threadId) return state;
  if (known(state, next.id) || state.done.includes(next.id)) return state;
  const ui = { ...state.ui, [next.id]: { phase: 'idle' as const } };
  return { ...state, questions: [...state.questions, next], ui };
}

/**
 * Applies one live `question.*` event. A duplicate changes nothing: asking an id already shown or
 * settled keeps the state, and answering or expiring an unknown id is ignored.
 * @param state - current state.
 * @param event - a thread item whose type starts with `question.`.
 * @param threadId - the thread shown; questions of other threads are ignored.
 * @returns the next state, the same object when nothing changed.
 */
export function applyQuestionEvent(
  state: QuestionsState,
  event: QuestionItem,
  threadId: string,
): QuestionsState {
  const { payload, type } = event;
  if (type === TYPE_QUESTION_ASKED) return asked(state, payload, threadId);
  const id = text(payload, 'id');
  if (type === TYPE_QUESTION_ANSWERED) {
    const ui: QuestionUi = { phase: 'answered', answeredIds: ids(payload['optionIds']) };
    return known(state, id) ? withCard(state, id, ui) : without(state, id);
  }
  return type === TYPE_QUESTION_EXPIRED ? without(state, id) : state;
}

/**
 * Applies fetched history (a page, a catch-up or older pages). A question settled anywhere in the
 * batch, or settled before and met again on an older page, is never shown. A card already on
 * screen keeps its place: an answer updates it, only an expiry removes it.
 * @param state - current state.
 * @param items - the question events of the batch.
 * @param threadId - the thread shown.
 * @returns the next state.
 */
export function replayQuestionEvents(
  state: QuestionsState,
  items: QuestionItem[],
  threadId: string,
): QuestionsState {
  const settled = items.filter((item) => item.type !== TYPE_QUESTION_ASKED);
  const closing = new Set(settled.map((item) => text(item.payload, 'id')));
  const opened = items.filter((item) => item.type === TYPE_QUESTION_ASKED);
  const next = opened.reduce((acc, item) => {
    const id = text(item.payload, 'id');
    if (!closing.has(id)) return asked(acc, item.payload, threadId);
    return known(acc, id) ? acc : without(acc, id);
  }, state);
  return settled.reduce((acc, item) => applyQuestionEvent(acc, item, threadId), next);
}

/** A 409 (answered elsewhere) must not wipe the ids an answered event already set. */
function keepAnswer(now: QuestionUi | undefined, next: QuestionUi): QuestionUi {
  const bare = next.phase === 'answered' && next.answeredIds === undefined;
  return bare && now?.phase === 'answered' ? now : next;
}

type QuestionsAction =
  | { type: 'live'; items: QuestionItem[]; threadId: string }
  | { type: 'replay'; items: QuestionItem[]; threadId: string }
  | { type: 'card'; id: string; ui: QuestionUi }
  | { type: 'remove'; id: string }
  | { type: 'reset' };

function reduce(state: QuestionsState, action: QuestionsAction): QuestionsState {
  switch (action.type) {
    case 'live':
      return action.items.reduce(
        (acc, item) => applyQuestionEvent(acc, item, action.threadId),
        state,
      );
    case 'replay':
      return replayQuestionEvents(state, action.items, action.threadId);
    case 'remove':
      return without(state, action.id);
    case 'reset':
      return initialQuestionsState;
    default:
      return withCard(state, action.id, keepAnswer(state.ui[action.id], action.ui));
  }
}

/** A failed answer: the card to show, 'gone' to drop it, or null when the session expired. */
function afterError(error: unknown): QuestionUi | 'gone' | null {
  if (isUnauthorized(error)) return null;
  if (error instanceof ApiError && error.code === 'not_found') return 'gone';
  if (error instanceof ApiError && error.code === 'conflict') return { phase: 'answered' };
  if (error instanceof ApiError && error.status === HTTP_FORBIDDEN) {
    return { phase: 'error', error: MESSAGE_FORBIDDEN };
  }
  return { phase: 'error' };
}

/** Dependencies of useQuestions. */
export interface QuestionsDeps {
  api: Api;
  threadId: string;
  onUnauthorized: () => void;
}

/** What useQuestions returns. */
export interface Questions {
  /** The open and answered questions of this thread. */
  state: QuestionsState;
  /**
   * Feeds thread items: live ones (the stream) update cards in place; replayed ones (history
   * pages) show only what is still open. Items that are not `question.*` events are ignored.
   */
  ingest: (items: ThreadItem[], replay: boolean) => void;
  /** Sends the answer; the card shows 'Sending…', then answered or an error. */
  answer: (question: PendingQuestion, optionIds: string[]) => void;
}

/**
 * True while a question waits for the user: the agent is waiting, not stalled.
 * @param questions - the thread's questions.
 * @returns whether one is unanswered.
 */
export function hasOpenQuestion(questions: Questions): boolean {
  const { questions: list, ui } = questions.state;
  return list.some((one) => (ui[one.id]?.phase ?? 'idle') !== 'answered');
}

/**
 * Ids of the tasks that wait on an unanswered question: their clocks do not run. A question that
 * names no task holds every pending task of the agent that asked.
 * @param questions - the thread's questions.
 * @param owners - owner agent of each task, by task id.
 * @param pending - ids of the pending tasks.
 * @returns the task ids.
 */
export function waitingQuestionTaskIds(
  questions: Questions,
  owners: Record<string, string>,
  pending: string[],
): string[] {
  const { questions: list, ui } = questions.state;
  const open = list.filter((one) => (ui[one.id]?.phase ?? 'idle') !== 'answered');
  return open.flatMap((one) =>
    one.taskId ? [one.taskId] : pending.filter((task) => owners[task] === one.agentId),
  );
}

function questionItems(items: ThreadItem[]): QuestionItem[] {
  return items.filter(
    (item): item is ThreadItem & QuestionItem =>
      item.type.startsWith(QUESTION_EVENT_PREFIX) && 'payload' in item,
  );
}

function useAnswer(
  { api, onUnauthorized }: Omit<QuestionsDeps, 'threadId'>,
  dispatch: Dispatch<QuestionsAction>,
) {
  return useCallback(
    (question: PendingQuestion, optionIds: string[]) => {
      const card = (ui: QuestionUi): void => dispatch({ type: 'card', id: question.id, ui });
      card({ phase: 'submitting' });
      const sent = api.answerQuestion
        ? api.answerQuestion(question.id, optionIds)
        : Promise.reject(new Error('answerQuestion is not available'));
      sent
        .then(() => card({ phase: 'answered', answeredIds: optionIds }))
        .catch((error: unknown) => {
          const next = afterError(error);
          if (next === 'gone') return dispatch({ type: 'remove', id: question.id });
          card(next ?? { phase: 'idle' });
          if (next === null) onUnauthorized();
        });
    },
    [api, onUnauthorized, dispatch],
  );
}

/**
 * Holds the questions agents ask in a thread, fed by the stream and history, and sends answers.
 * @param deps - backend, thread and unauthorized handler.
 * @returns the state and its actions.
 */
export function useQuestions(deps: QuestionsDeps): Questions {
  const { threadId } = deps;
  const [all, dispatch] = useReducer(reduce, initialQuestionsState);
  useEffect(() => dispatch({ type: 'reset' }), [threadId]);
  const state = useMemo(() => {
    const questions = all.questions.filter((one) => one.threadId === threadId);
    return questions.length === all.questions.length ? all : { ...all, questions };
  }, [all, threadId]);
  const ingest = useCallback(
    (items: ThreadItem[], replay: boolean) => {
      const found = questionItems(items);
      if (found.length > 0) dispatch({ type: replay ? 'replay' : 'live', items: found, threadId });
    },
    [threadId],
  );
  return { state, ingest, answer: useAnswer(deps, dispatch) };
}

/**
 * Wraps the thread's dispatch so every stream event and history page also reaches the questions.
 * @param dispatch - the thread reducer's dispatch.
 * @param ingest - the questions' feed.
 * @returns a stable dispatch to give the stream and the history loader.
 */
export function useQuestionTap(
  dispatch: Dispatch<ThreadAction>,
  ingest: Questions['ingest'],
): Dispatch<ThreadAction> {
  return useCallback(
    (action: ThreadAction) => {
      if (action.type === 'event') ingest([action.event], false);
      if (action.type === 'page' || action.type === 'prepend') ingest(action.events, true);
      dispatch(action);
    },
    [dispatch, ingest],
  );
}
