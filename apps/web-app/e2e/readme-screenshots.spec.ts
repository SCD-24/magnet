import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { FIXED_TIME } from './mock/ids';
import { MOCK_SETTINGS_PAGES, settingsNav } from './support/settings';
import { deliverHistory, openApp, sendMessage, threadScrollSettled } from './support/visual';

const OUT_DIR = fileURLToPath(new URL('../test-results/readme', import.meta.url));
const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 390, height: 844 };
const SCHEMES = ['light', 'dark'] as const;

test.skip(
  process.env.E2E_README_SHOTS !== '1',
  'set E2E_README_SHOTS=1 to take README screenshots',
);

/** Parks the pointer in a corner so no hover state leaks into a capture. */
async function parkPointer(page: Page): Promise<void> {
  await page.mouse.move(0, 0);
}

async function waitForFonts(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
}

async function capture(page: Page, name: string): Promise<void> {
  await parkPointer(page);
  await waitForFonts(page);
  await page.screenshot({ path: `${OUT_DIR}/${name}.png` });
}

for (const scheme of SCHEMES) {
  test.describe(`${scheme} theme`, () => {
    test.use({ colorScheme: scheme, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' });
    test.beforeEach(async ({ page }) => {
      mkdirSync(OUT_DIR, { recursive: true });
      await page.clock.setFixedTime(FIXED_TIME);
    });

    test('chat with an approval and an agent handoff', async ({ page, request }) => {
      await page.setViewportSize(DESKTOP);
      const push = await openApp(page, request, { thread: 'full', agents: 'two' });
      const threadId = await sendMessage(page, 'Run the checks and email ops when they pass.');
      await deliverHistory(request, push, threadId);
      await expect(page.locator('.turn-agent:not(.turn-streaming)')).toHaveCount(2);
      await threadScrollSettled(page);
      await capture(page, `chat-${scheme}`);
    });

    test('room', async ({ page, request }) => {
      await page.setViewportSize(DESKTOP);
      await openApp(page, request, { agents: 'two' });
      await page
        .getByRole('list', { name: 'Rooms' })
        .getByRole('button', { name: /Launch plan/ })
        .click();
      await expect(page.getByRole('region', { name: 'Room Launch plan' })).toBeVisible();
      await capture(page, `room-${scheme}`);
    });

    test('tools settings', async ({ page, request }) => {
      await page.setViewportSize(DESKTOP);
      await openApp(page, request, { agents: 'two' });
      const tools = MOCK_SETTINGS_PAGES.find((p) => p.id === 'tools');
      await page.goto(tools?.path ?? '/settings/tools');
      await expect(settingsNav(page)).toBeVisible();
      await capture(page, `tools-${scheme}`);
    });

    test('chat on a phone', async ({ page, request }) => {
      await page.setViewportSize(MOBILE);
      const push = await openApp(page, request, { thread: 'full', agents: 'two' });
      const threadId = await sendMessage(page, 'Run the checks and email ops when they pass.');
      await deliverHistory(request, push, threadId);
      await expect(page.locator('.turn-agent:not(.turn-streaming)')).toHaveCount(2);
      await threadScrollSettled(page);
      await capture(page, `chat-phone-${scheme}`);
    });
  });
}
