import { test } from '@playwright/test';
import { openReplyApp, sendAndReply, CODE_REPLY } from './support/markdown';
import { expectRegion, useFixedClock } from './support/visual';

const FORMATTED = [
  '# Release plan',
  'Ship **two** things:',
  '',
  '1. Fix the build',
  '   - tidy the cache',
  '2. Cut the release',
  '',
  '> Freeze at noon.',
  '',
  '| Step | Owner |',
  '| --- | --- |',
  '| Build | Ana |',
  '| Release | Ben |',
].join('\n');

const AGENT_TURN = '.turn-agent:not(.turn-streaming)';

// The visual projects pin the time zone and locale; the clock is frozen here.
useFixedClock();
test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

test.describe('markdown reply snapshots', () => {
  test('formatted reply (headings, lists, table, quote)', async ({ page }) => {
    await sendAndReply(page, await openReplyApp(page), FORMATTED);
    await expectRegion(page, page.locator(AGENT_TURN), 'markdown-formatted-reply');
  });

  test('code block with Copy and Copied', async ({ page }) => {
    await sendAndReply(page, await openReplyApp(page), CODE_REPLY);
    const block = page.locator('.code-block');
    await expectRegion(page, block, 'markdown-code-block-copy');
    await page.getByRole('button', { name: 'Copy sh code' }).click();
    await expectRegion(page, block, 'markdown-code-block-copied');
  });

  test('reply actions row', async ({ page }) => {
    await sendAndReply(page, await openReplyApp(page), 'All done, nothing else to add.');
    await expectRegion(page, page.locator(AGENT_TURN), 'markdown-reply-actions');
  });
});
