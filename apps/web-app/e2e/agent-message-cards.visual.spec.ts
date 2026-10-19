import { expect, test } from '@playwright/test';
import { chainFixture, openAgentMessageApp } from './support/agent-messages';
import { expectScreen, threadScrollSettled, useFixedClock } from './support/visual';

const CHAIN_CARDS = 2;

// The visual projects pin the time zone and locale; the clock is frozen here.
useFixedClock();

test.describe('agent message card snapshots', () => {
  test('agent-message-cards', async ({ page, request }) => {
    const app = await openAgentMessageApp(page, request);
    app.deliver(chainFixture());
    await expect(page.locator('.agent-message-card')).toHaveCount(CHAIN_CARDS);
    await threadScrollSettled(page);
    await expectScreen(page, 'agent-message-cards');
  });

  test('agent-message-cards-expanded', async ({ page, request }) => {
    const app = await openAgentMessageApp(page, request);
    app.deliver(chainFixture());
    const chain = page.locator('.agent-message-card').first();
    await chain.getByRole('button', { name: 'Show more' }).click();
    await chain.getByRole('button', { name: 'Show 1 more reply' }).click();
    await threadScrollSettled(page);
    await expectScreen(page, 'agent-message-cards-expanded');
  });
});
