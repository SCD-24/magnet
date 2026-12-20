import { send, type ApiConfig } from './api';

export async function answerQuestion(
  config: ApiConfig,
  questionId: string,
  optionIds: string[],
): Promise<void> {
  const id = encodeURIComponent(questionId);
  const url = config.apiUrl + '/v1/questions/' + id + '/answer';
  await send<unknown>(config, url, { optionIds });
}
