import { expect, test, type Page } from '@playwright/test';
import { deliverHistory, MOCK_URL, openApp, sendMessage } from './support/visual';

const DESKTOP_VIEWPORTS = [
  { width: 900, height: 800 },
  { width: 1280, height: 800 },
  { width: 1600, height: 900 },
];
const MOBILE_VIEWPORT = { width: 390, height: 844 };
/** Sub-pixel rounding allowance between the composer box and the thread column edges. */
const EDGE_TOLERANCE_PX = 2;

interface Edges {
  left: number;
  right: number;
}

/** Left and right edges of the widest turn in the thread. */
function widestTurn(page: Page): Promise<Edges> {
  return page.locator('.turn').evaluateAll((turns) => {
    const boxes = turns.map((turn) => turn.getBoundingClientRect());
    const widest = boxes.reduce((a, b) => (b.width > a.width ? b : a));
    return { left: widest.left, right: widest.right };
  });
}

async function composerBox(page: Page): Promise<Edges> {
  const box = await page.locator('.composer-box').boundingBox();
  if (!box) throw new Error('composer box is not rendered');
  return { left: box.x, right: box.x + box.width };
}

/** Opens the app on the fixture thread with its whole history rendered. */
async function openFullThread(page: Page, request: Parameters<typeof openApp>[1]): Promise<void> {
  const push = await openApp(page, request, { thread: 'full' });
  const threadId = await sendMessage(page, 'Run the checks and email ops when they pass.');
  await deliverHistory(request, push, threadId);
  await expect(page.locator('.turn-agent:not(.turn-streaming)').first()).toBeVisible();
}

test.describe('thread width', () => {
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });

  for (const viewport of DESKTOP_VIEWPORTS) {
    test(`composer lines up with the thread column at ${String(viewport.width)}px`, async ({
      page,
      request,
    }) => {
      await page.setViewportSize(viewport);
      await openFullThread(page, request);
      const turn = await widestTurn(page);
      const composer = await composerBox(page);
      expect(Math.abs(composer.left - turn.left)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
      expect(Math.abs(composer.right - turn.right)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
    });
  }

  test('composer stays inside a phone viewport', async ({ page, request }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openFullThread(page, request);
    const scroll = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.clientWidth);
    const composer = await composerBox(page);
    expect(composer.left).toBeGreaterThanOrEqual(0);
    expect(composer.right).toBeLessThanOrEqual(MOBILE_VIEWPORT.width);
  });
});
