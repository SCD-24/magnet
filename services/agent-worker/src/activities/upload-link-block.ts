import type { RunContext } from '@magnet/runtime-contracts';

export const UPLOAD_LINK_HREF = 'magnet://upload';

export const UPLOAD_LINK_NOTICE = [
  `To ask the user for a file you do not have, write the link [Attach file](${UPLOAD_LINK_HREF}) in your reply.`,
  'It shows as a button that opens the file picker.',
  'Say what file you need and why in one sentence, and tell them to send their message after attaching.',
  'Do not use this link for anything else.',
].join(' ');

export const CHANNEL_FILE_NOTICE =
  'If you need a file from the user, ask them to send it in this channel. Do not write magnet:// links: they do not work here.';

export function uploadLinkBlock(context: RunContext): string {
  if (context.replySurface === 'web') return UPLOAD_LINK_NOTICE;
  if (context.replySurface === 'channel') return CHANNEL_FILE_NOTICE;
  return '';
}
