import { expect, test } from '@playwright/test';
import {
  RECIPIENT_ID,
  SENDER_ID,
  chainFixture,
  item,
  openAgentMessageApp,
  type AgentMessageApp,
} from './support/agent-messages';
import { expectScreen, threadScrollSettled, useFixedClock } from './support/visual';

const CHAIN_CARDS = 2;
const SENDER_THREAD_ID = 'e2e-sender-thread';

function deliverChain(app: AgentMessageApp): void {
  for (const message of chainFixture()) {
    const shown = { ...message, from: RECIPIENT_ID, to: SENDER_ID };
    const withThread = { ...item(app.threadId, shown), sender_thread_id: SENDER_THREAD_ID };
    app.push(withThread as never);
  }
}

useFixedClock();

test.describe('agent message card snapshots', () => {
  test('agent-message-cards', async ({ page, request }) => {
    const app = await openAgentMessageApp(page, request);
    deliverChain(app);
    await expect(page.locator('.agent-message-card')).toHaveCount(CHAIN_CARDS);
    await threadScrollSettled(page);
    await expectScreen(page, 'agent-message-cards');
  });

  test('agent-message-cards-expanded', async ({ page, request }) => {
    const app = await openAgentMessageApp(page, request);
    deliverChain(app);
    const chain = page.locator('.agent-message-card').first();
    await chain.getByRole('button', { name: 'Show more' }).click();
    await chain.getByRole('button', { name: 'Show 1 more reply' }).click();
    await threadScrollSettled(page);
    await expectScreen(page, 'agent-message-cards-expanded');
  });
});
