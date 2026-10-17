import { expect, test } from '@playwright/test';
import { chainFixture, openAgentMessageApp } from './support/agent-messages';
import { expectScreen } from './support/visual';

const CHAIN_CARDS = 2;

// Message times render in the browser's zone; pin it so baselines match on every machine.
test.use({ timezoneId: 'UTC', locale: 'en-US' });

test.describe('agent message card snapshots', () => {
  test('agent-message-cards', async ({ page, request }) => {
    const app = await openAgentMessageApp(page, request);
    app.deliver(chainFixture());
    await expect(page.locator('.agent-message-card')).toHaveCount(CHAIN_CARDS);
    await expectScreen(page, 'agent-message-cards');
  });

  test('agent-message-cards-expanded', async ({ page, request }) => {
    const app = await openAgentMessageApp(page, request);
    app.deliver(chainFixture());
    const chain = page.locator('.agent-message-card').first();
    await chain.getByRole('button', { name: 'Show more' }).click();
    await chain.getByRole('button', { name: 'Show 1 more reply' }).click();
    await expectScreen(page, 'agent-message-cards-expanded');
  });
});
