import type { RunContext } from '@magnet/runtime-contracts';

/** The one href the web app renders as an "Attach file" button (Markdown.tsx, exact match). */
export const UPLOAD_LINK_HREF = 'magnet://upload';

/** Told only on a turn whose reply is read in the web chat (#540). */
export const UPLOAD_LINK_NOTICE = [
  `To ask the user for a file you do not have, write the link [Attach file](${UPLOAD_LINK_HREF}) in your reply.`,
  'It shows as a button that opens the file picker.',
  'Say what file you need and why in one sentence, and tell them to send their message after attaching.',
  'Do not use this link for anything else.',
].join(' ');

/** Told on a turn whose reply is read in Slack, Teams, email or SMS, where the link is not a button. */
export const CHANNEL_FILE_NOTICE =
  'If you need a file from the user, ask them to send it in this channel. Do not write magnet:// links: they do not work here.';

/**
 * The file-request notice: the upload link only for a web-chat turn, the channel wording for a
 * channel turn, nothing otherwise (agent messages, wakes, routines, sub-agents, unknown origin).
 * @param context - the run context built by agent-runtime.
 */
export function uploadLinkBlock(context: RunContext): string {
  if (context.replySurface === 'web') return UPLOAD_LINK_NOTICE;
  if (context.replySurface === 'channel') return CHANNEL_FILE_NOTICE;
  return '';
}
