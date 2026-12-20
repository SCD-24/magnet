import type { Api } from '../api';
import type { ThreadProps } from './Thread';

export function readsOf(
  api: Pick<Api, 'taskFeedback' | 'taskStatus'>,
): Pick<ThreadProps, 'onVote' | 'onAskStatus'> {
  return { onVote: api.taskFeedback, onAskStatus: api.taskStatus };
}
