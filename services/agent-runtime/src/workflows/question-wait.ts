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

/** Tool result text of a question whose time ran out with no answer. */
export const QUESTION_NOT_ANSWERED_TEXT = 'The user did not answer in time.';

/** Longest a question can stay open (the worker refuses a longer time to live, #968). */
const QUESTION_WAIT_MAX_MS = 604_800_000;
const RUNTIME_MAX_ATTEMPTS = 5;

type QuestionStep = Extract<StepResult, { kind: 'awaiting_question' }>;

const questionAnswered = defineSignal<[QuestionAnsweredSignal]>(QUESTION_ANSWERED_SIGNAL);

// Same options as the task workflow's runtime activities.
const runtime = proxyActivities<Pick<RuntimeActivities, 'setTaskStatus'> & QuestionActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: RUNTIME_MAX_ATTEMPTS },
});

/** Recorded answers to the questions one workflow run asked. */
export interface QuestionWaiter {
  /**
   * Resolves when the question has an answer, or when `expiresAt` has passed (whichever is first);
   * an answer already recorded resolves at once.
   * @returns the chosen option ids, or undefined when the time ran out first.
   */
  waitForAnswer(questionId: string, expiresAt: string): Promise<string[] | undefined>;
}

/**
 * Install the questionAnswered signal handler. Call at workflow start so an answer that lands
 * before the wait is kept. The first answer to a question wins; a signal that fails the schema,
 * or names a question this run never waits on, is held or ignored and starts nothing.
 * @returns a waiter over the recorded answers.
 */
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
      const left = Math.min(Date.parse(expiresAt) - Date.now(), QUESTION_WAIT_MAX_MS);
      // A deadline that does not parse is no deadline: do not wait on it.
      if (!answers.has(questionId) && !(left > 0)) return undefined;
      await condition(() => answers.has(questionId), left);
      return answers.get(questionId);
    },
  };
}

function toolResult(toolUseId: string, content: string, isError: boolean): ToolResultModelBlock {
  return { type: 'tool_result', toolUseId, content, isError };
}

/**
 * Wait for the user's answer to the step's question and return the state to resume the step with:
 * the ask call's tool result (the chosen option labels, or the timeout text) is added to
 * `completed`. The task shows as awaiting_approval while it waits ("needs the user": the board and
 * the VM keep-awake already read that status so); it is running again before the step resumes.
 * @param input - the task workflow input.
 * @param step - the awaiting_question step result.
 * @param questions - the recorded answers.
 * @returns the step state to resume with.
 */
export async function resumeAfterQuestion(
  input: TaskWorkflowInput,
  step: QuestionStep,
  questions: QuestionWaiter,
): Promise<StepState> {
  const { userId, taskId } = input;
  await runtime.setTaskStatus({ userId, taskId, status: 'awaiting_approval' });
  const optionIds = await questions.waitForAnswer(step.questionId, step.expiresAt);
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
