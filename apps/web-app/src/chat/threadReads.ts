import type { Api } from '../api';
import type { ThreadProps } from './Thread';

/**
 * The thread's per-task reads taken from the API client: the thumbs vote and 'Ask for status'.
 * @param api - the API client (partial fakes may lack either).
 * @returns the matching Thread props.
 */
export function readsOf(
  api: Pick<Api, 'taskFeedback' | 'taskStatus'>,
): Pick<ThreadProps, 'onVote' | 'onAskStatus'> {
  return { onVote: api.taskFeedback, onAskStatus: api.taskStatus };
}
