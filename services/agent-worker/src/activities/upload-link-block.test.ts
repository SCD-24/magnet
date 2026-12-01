import type { RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { stableContext, volatileContext } from './prompt-context.js';
import {
  CHANNEL_FILE_NOTICE,
  UPLOAD_LINK_HREF,
  UPLOAD_LINK_NOTICE,
  uploadLinkBlock,
} from './upload-link-block.js';

const base: RunContext = { turns: [], memoryItems: [] };

describe('file-request notice (#540)', () => {
  it('tells a web-chat turn the exact upload link, in the task context only', () => {
    const context: RunContext = { ...base, replySurface: 'web' };
    expect(volatileContext(context)).toBe(UPLOAD_LINK_NOTICE);
    expect(stableContext(context)).toBe('');
    expect(UPLOAD_LINK_NOTICE).toContain('[Attach file](magnet://upload)');
    expect(UPLOAD_LINK_NOTICE).toContain('Do not use this link for anything else.');
  });

  it('keeps the href the web app matches exactly: no query, no path, lower case', () => {
    expect(UPLOAD_LINK_HREF).toBe('magnet://upload');
  });

  it('tells a channel turn to ask in the channel and never shows the link', () => {
    const text = volatileContext({ ...base, replySurface: 'channel' });
    expect(text).toBe(CHANNEL_FILE_NOTICE);
    expect(text).not.toContain(UPLOAD_LINK_HREF);
  });

  it('says nothing when the surface is unset (agent message, wake, routine, sub-agent)', () => {
    expect(uploadLinkBlock(base)).toBe('');
    expect(volatileContext(base)).toBe('');
    expect(volatileContext({ ...base, unattended: true })).not.toContain(UPLOAD_LINK_HREF);
  });

  it('is unset for an unknown surface value from an old or forged context', () => {
    const odd = { ...base, replySurface: 'Web' } as unknown as RunContext;
    expect(uploadLinkBlock(odd)).toBe('');
  });

  it('pins the text', () => {
    expect(UPLOAD_LINK_NOTICE).toMatchInlineSnapshot(
      `"To ask the user for a file you do not have, write the link [Attach file](magnet://upload) in your reply. It shows as a button that opens the file picker. Say what file you need and why in one sentence, and tell them to send their message after attaching. Do not use this link for anything else."`,
    );
  });
});
