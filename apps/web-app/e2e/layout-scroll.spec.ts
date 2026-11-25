import { expect, test, type Page } from '@playwright/test';
import { openLongThread, pushReply, threadRegion } from './support/long-thread';
import { AGENT_HANDLE, MOCK_URL } from './support/visual';

test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

const PANEL_NAME = `@${AGENT_HANDLE} details`;
const DESKTOP_VIEWPORT = { width: 1280, height: 800 };
const MOBILE_VIEWPORT = { width: 390, height: 844 };
/** The latest page of the 'long' seed holds 30 turns; these live replies lift the thread past 50. */
const LIVE_REPLIES = 22;
const MIN_TURNS = 50;

/** Whether the page itself (not an inner scroller) is taller than the window. */
function pageOverflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
}

async function openOverflowingChat(page: Page, request: Parameters<typeof openLongThread>[1]) {
  const push = await openLongThread(page, request);
  for (let n = 1; n <= LIVE_REPLIES; n += 1) pushReply(push, n);
  const region = threadRegion(page);
  await expect(region.getByText(`Live reply ${String(LIVE_REPLIES)}`)).toBeAttached();
  expect(await region.locator('.turn-bubble').count()).toBeGreaterThanOrEqual(MIN_TURNS);
  await page.locator('.chat-header-toggle').click();
  await expect(
    page
      .getByRole('complementary', { name: PANEL_NAME })
      .or(page.getByRole('dialog', { name: PANEL_NAME })),
  ).toBeVisible();
}

for (const [name, viewport] of [
  ['desktop', DESKTOP_VIEWPORT],
  ['mobile', MOBILE_VIEWPORT],
] as const) {
  test.describe(`page scroll (${name})`, () => {
    test.use({ viewport });

    test('a long thread with the agent panel open does not scroll the page', async ({
      page,
      request,
    }) => {
      await openOverflowingChat(page, request);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
    });
  });
}
