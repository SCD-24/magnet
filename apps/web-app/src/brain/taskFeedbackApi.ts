import { TaskFeedbackRequest, TaskFeedbackResponse } from '@magnet/api-contract';
import { send, type ApiConfig } from '../api';

/** A thumbs up or down on a finished task. */
export type TaskVerdict = TaskFeedbackRequest['verdict'];

/**
 * Casts the user's verdict on a finished task (`POST /v1/tasks/:taskId/feedback`).
 * The first verdict wins: a repeat vote answers with the stored one, which can differ from `verdict`.
 * @param config - base URLs and token getter.
 * @param taskId - the finished task.
 * @param verdict - the thumb the user chose.
 * @returns the stored verdict. Failures reject with an ApiError (404 unknown task, 409 `task_not_finished`).
 */
export async function sendTaskFeedback(
  config: ApiConfig,
  taskId: string,
  verdict: TaskVerdict,
): Promise<TaskFeedbackResponse> {
  const url = `${config.apiUrl}/v1/tasks/${encodeURIComponent(taskId)}/feedback`;
  const body = TaskFeedbackRequest.parse({ verdict });
  return TaskFeedbackResponse.parse(await send(config, url, body, 'POST'));
}
