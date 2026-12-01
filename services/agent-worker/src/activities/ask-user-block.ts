import type { AgentTool, RunContext } from '@magnet/runtime-contracts';
import { offers } from './environment-block.js';

/** Told on a turn whose reply is read in the web chat or a room, where the question card shows (#958). */
export const ASK_USER_NOTICE = [
  'You can ask the user a question with ask_user.',
  'Ask only when you cannot go on without them.',
  'Write the question so they can answer it without reading anything else, starting with what you need ("Which environment should I deploy to?").',
  'Offer the real choices, not yes or no when a name is clearer.',
  'Put the option you would pick first and start its description with "Recommended:".',
  'If the answer may be none of them, add the option "Something else"; if they pick it, ask for the details in your next message.',
  'Call ask_user on its own, one question at a time.',
  'If the result says the user did not answer in time, do not ask again: do the part that needs no answer, make the safest choice for the rest, and say in your reply what you chose.',
].join(' ');

/** Told on a turn whose reply is read in Slack, Teams, email or SMS, where a question card does not show. */
export const ASK_USER_CHANNEL_NOTICE = [
  'The user reads your replies in a channel, where a question card does not show.',
  'Do not call ask_user.',
  'If you cannot go on without an answer, ask it in your reply in one sentence and stop; their next message is the answer.',
  'Name the choices in that sentence, your pick first ("Which environment should I deploy to: staging, my pick, or production?"), so they can answer in a few words.',
].join(' ');

/** Told on a turn with no reply surface (agent message, wake, delegation, sub-agent): the ask may be refused. */
export const ASK_USER_REFUSED_NOTICE = [
  'If ask_user returns not_available, nobody can be asked in this task: do not retry.',
  'Tell your lead what you need in your result, or make the safest choice and say in your reply which one you made.',
].join(' ');

/**
 * The ask_user notice for this turn: how to ask on a web or room turn, not to ask on a channel
 * turn, what to do when the ask is refused otherwise. Empty when the tool is not offered or the
 * run is unattended (the unattended block names ask_user then).
 * @param context - the run context built by agent-runtime.
 * @param tools - the tools offered this turn.
 * @returns the notice, or an empty string.
 */
export function askUserBlock(context: RunContext, tools: readonly AgentTool[]): string {
  if (!offers(tools, 'ask_user', 'ask')) return '';
  if (context.unattended === true) return '';
  if (context.replySurface === 'web') return ASK_USER_NOTICE;
  if (context.replySurface === 'channel') return ASK_USER_CHANNEL_NOTICE;
  return ASK_USER_REFUSED_NOTICE;
}
