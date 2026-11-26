import { send, type ApiConfig } from './api';

/**
 * Sends the user's answer to an agent's question (`POST /v1/questions/:id/answer`). The endpoint
 * is the one proposed on issue #942 and may not exist on the server yet.
 * @param config - base URLs and token getter.
 * @param questionId - the question answered.
 * @param optionIds - ids of the options chosen; one unless the question allows several.
 * @returns resolves when the server accepted the answer. A 404 means the question is gone, a 409
 *   that it was already answered.
 */
export async function answerQuestion(
  config: ApiConfig,
  questionId: string,
  optionIds: string[],
): Promise<void> {
  const id = encodeURIComponent(questionId);
  const url = config.apiUrl + '/v1/questions/' + id + '/answer';
  await send<unknown>(config, url, { optionIds });
}
