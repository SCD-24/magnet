import { useCallback, useEffect, useMemo, useReducer, type Dispatch } from 'react';
import { ApiError, HTTP_FORBIDDEN, isUnauthorized, type Api, type ThreadItem } from '../api';
import type { QuestionOption, QuestionPhase } from './QuestionCard';
import type { ThreadAction } from './threadReducer';

export const QUESTION_EVENT_PREFIX = 'question.';
export const TYPE_QUESTION_ASKED = 'question.asked';
export const TYPE_QUESTION_ANSWERED = 'question.answered';
export const TYPE_QUESTION_EXPIRED = 'question.expired';
const MESSAGE_FORBIDDEN = 'You are not allowed to answer this question.';

export interface PendingQuestion {
  id: string;
  threadId: string;
  agentId: string;
  question: string;
  options: QuestionOption[];
  multiple: boolean;
  expiresAt?: string;
  taskId?: string;
}

export interface QuestionUi {
  phase: QuestionPhase;
  answeredIds?: string[];
  error?: string;
}

export interface QuestionsState {
  questions: PendingQuestion[];
  ui: Record<string, QuestionUi>;
  done: string[];
}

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

export function parseQuestion(payload: Payload): PendingQuestion | null {
  const [id, threadId] = [text(payload, 'id'), text(payload, 'threadId')];
  const [agentId, question] = [text(payload, 'agentId'), text(payload, 'question')];
  const raw = payload['options'];
  const options = Array.isArray(raw) ? raw.flatMap(parseOption) : [];
  if (!id || !threadId || !agentId || !question || options.length === 0) return null;
  const taskId = text(payload, 'taskId');
  const multiple = payload['multiple'] === true;
  const expiresAt = text(payload, 'expiresAt');
  const closes = Number.isNaN(Date.parse(expiresAt)) ? {} : { expiresAt };
  return { id, threadId, agentId, question, options, multiple, ...closes, ...tasked(taskId) };
}

function tasked(taskId: string): { taskId?: string } {
  return taskId ? { taskId } : {};
}

function known(state: QuestionsState, id: string): boolean {
  return state.questions.some((one) => one.id === id);
}

function withCard(state: QuestionsState, id: string, ui: QuestionUi): QuestionsState {
  return known(state, id) ? { ...state, ui: { ...state.ui, [id]: ui } } : state;
}

function settled(state: QuestionsState, id: string, ui: QuestionUi): QuestionsState {
  const now = state.ui[id];
  if (!isOpen(now) && ui.phase !== 'answered') return state;
  return withCard(state, id, keepAnswer(now, ui));
}

function without(state: QuestionsState, id: string): QuestionsState {
  if (state.done.includes(id)) return state;
  const ui = { ...state.ui };
  delete ui[id];
  const questions = state.questions.filter((one) => one.id !== id);
  return { questions, ui, done: [...state.done, id] };
}

function expire(state: QuestionsState, id: string): QuestionsState {
  if (!known(state, id)) return without(state, id);
  if (state.ui[id]?.phase === 'answered') return state;
  const done = state.done.includes(id) ? state.done : [...state.done, id];
  return { ...state, ui: { ...state.ui, [id]: { phase: 'expired' } }, done };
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
  return type === TYPE_QUESTION_EXPIRED ? expire(state, id) : state;
}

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

function isOpen(ui: QuestionUi | undefined): boolean {
  const phase = ui?.phase ?? 'idle';
  return phase !== 'answered' && phase !== 'expired' && phase !== 'closed';
}

function keepAnswer(now: QuestionUi | undefined, next: QuestionUi): QuestionUi {
  const bare = next.phase === 'answered' && next.answeredIds === undefined;
  return bare && now?.phase === 'answered' ? now : next;
}

type QuestionsAction =
  | { type: 'live'; items: QuestionItem[]; threadId: string }
  | { type: 'replay'; items: QuestionItem[]; threadId: string }
  | { type: 'card'; id: string; ui: QuestionUi }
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
    case 'reset':
      return initialQuestionsState;
    default:
      return settled(state, action.id, action.ui);
  }
}

function afterError(error: unknown): QuestionUi | null {
  if (isUnauthorized(error)) return null;
  if (error instanceof ApiError && error.code === 'not_found') return { phase: 'closed' };
  if (error instanceof ApiError && error.code === 'conflict') return { phase: 'answered' };
  if (error instanceof ApiError && error.status === HTTP_FORBIDDEN) {
    return { phase: 'error', error: MESSAGE_FORBIDDEN };
  }
  return { phase: 'error' };
}

export interface QuestionsDeps {
  api: Api;
  threadId: string;
  onUnauthorized: () => void;
}

export interface Questions {
  state: QuestionsState;
  ingest: (items: ThreadItem[], replay: boolean) => void;
  answer: (question: PendingQuestion, optionIds: string[]) => void;
}

export function hasOpenQuestion(questions: Questions): boolean {
  const { questions: list, ui } = questions.state;
  return list.some((one) => isOpen(ui[one.id]));
}

export function waitingQuestionTaskIds(
  questions: Questions,
  owners: Record<string, string>,
  pending: string[],
): string[] {
  const { questions: list, ui } = questions.state;
  const open = list.filter((one) => isOpen(ui[one.id]));
  return open.flatMap((one) =>
    one.taskId ? [one.taskId] : pending.filter((task) => owners[task] === one.agentId),
  );
}

export function askingAgentIds(questions: Questions): Set<string> {
  const { questions: list, ui } = questions.state;
  return new Set(list.filter((one) => isOpen(ui[one.id])).map((one) => one.agentId));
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
          card(next ?? { phase: 'idle' });
          if (next === null) onUnauthorized();
        });
    },
    [api, onUnauthorized, dispatch],
  );
}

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
