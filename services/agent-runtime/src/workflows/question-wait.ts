import { condition, defineSignal, proxyActivities, setHandler } from '@temporalio/workflow';
import {
  AGENT_RUNTIME_QUEUE,
  QUESTION_ANSWERED_SIGNAL,
  questionAnsweredSignalSchema,
} from '@magnet/runtime-contracts';
import type {
  QuestionAnsweredSignal,
  RuntimeActivities,
  StepResult,
  StepState,
  TaskWorkflowInput,
  ToolResultModelBlock,
} from '@magnet/runtime-contracts';
import type { QuestionActivities } from '../question-answer.js';
import type { QuestionExpiryActivities } from '../question-expiry.js';

export const QUESTION_NOT_ANSWERED_TEXT = 'The user did not answer in time.';

const QUESTION_WAIT_MAX_MS = 604_800_000;
const RUNTIME_MAX_ATTEMPTS = 5;
const LATE_ANSWER_GRACE_MS = 30_000;

type QuestionStep = Extract<StepResult, { kind: 'awaiting_question' }>;

const questionAnswered = defineSignal<[QuestionAnsweredSignal]>(QUESTION_ANSWERED_SIGNAL);

const runtime = proxyActivities<
  Pick<RuntimeActivities, 'setTaskStatus'> & QuestionActivities & QuestionExpiryActivities
>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: RUNTIME_MAX_ATTEMPTS },
});

export interface QuestionWaiter {
  waitForAnswer(questionId: string, expiresAt: string): Promise<string[] | undefined>;
  waitForLateAnswer(questionId: string): Promise<string[] | undefined>;
}

export function installQuestionHandler(): QuestionWaiter {
  const answers = new Map<string, string[]>();
  setHandler(questionAnswered, (signal) => {
    const parsed = questionAnsweredSignalSchema.safeParse(signal);
    if (parsed.success && !answers.has(parsed.data.questionId)) {
      answers.set(parsed.data.questionId, parsed.data.optionIds);
    }
  });
  return {
    async waitForAnswer(questionId, expiresAt) {
      if (answers.has(questionId)) return answers.get(questionId);
      const left = Math.min(Date.parse(expiresAt) - Date.now(), QUESTION_WAIT_MAX_MS);
      if (!Number.isFinite(left) || left <= 0) return undefined;
      await condition(() => answers.has(questionId), left);
      return answers.get(questionId);
    },
    async waitForLateAnswer(questionId) {
      await condition(() => answers.has(questionId), LATE_ANSWER_GRACE_MS);
      return answers.get(questionId);
    },
  };
}

function toolResult(toolUseId: string, content: string, isError: boolean): ToolResultModelBlock {
  return { type: 'tool_result', toolUseId, content, isError };
}

async function expire(
  { userId, taskId }: TaskWorkflowInput,
  questionId: string,
  questions: QuestionWaiter,
): Promise<string[] | undefined> {
  const { outcome } = await runtime.expireQuestion({ userId, taskId, questionId });
  return outcome === 'answered' ? questions.waitForLateAnswer(questionId) : undefined;
}

export async function resumeAfterQuestion(
  input: TaskWorkflowInput,
  step: QuestionStep,
  questions: QuestionWaiter,
  countWait: () => void,
): Promise<StepState> {
  const { userId, taskId } = input;
  countWait();
  await runtime.setTaskStatus({ userId, taskId, status: 'awaiting_approval' });
  const waited = await questions.waitForAnswer(step.questionId, step.expiresAt);
  const optionIds = waited ?? (await expire(input, step.questionId, questions));
  await runtime.setTaskStatus({ userId, taskId, status: 'running' });
  const result =
    optionIds === undefined
      ? { content: QUESTION_NOT_ANSWERED_TEXT, isError: false }
      : await runtime.describeQuestionAnswer({ userId, questionId: step.questionId, optionIds });
  const completed = [
    ...(step.state.completed ?? []),
    toolResult(step.toolUseId, result.content, result.isError),
  ];
  return { ...step.state, completed };
}
