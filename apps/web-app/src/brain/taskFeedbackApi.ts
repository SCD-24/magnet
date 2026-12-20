import { TaskFeedbackRequest, TaskFeedbackResponse } from '@magnet/api-contract';
import { send, type ApiConfig } from '../api';

export type TaskVerdict = TaskFeedbackRequest['verdict'];

export async function sendTaskFeedback(
  config: ApiConfig,
  taskId: string,
  verdict: TaskVerdict,
): Promise<TaskFeedbackResponse> {
  const url = `${config.apiUrl}/v1/tasks/${encodeURIComponent(taskId)}/feedback`;
  const body = TaskFeedbackRequest.parse({ verdict });
  return TaskFeedbackResponse.parse(await send(config, url, body, 'POST'));
}
