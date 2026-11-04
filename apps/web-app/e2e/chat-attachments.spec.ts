import { expect, test, type Page } from '@playwright/test';
import { mockUrl } from './mock/http';
import { expectNoSeriousViolations, signInWithStream } from './support/a11y';

const MOCK_URL = mockUrl();
const THREAD_ROOT = '.thread';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);
const FILES = [
  { name: 'photo.png', mimeType: 'image/png', buffer: PNG_1X1 },
  { name: 'page.html', mimeType: 'text/html', buffer: Buffer.from('<script>1</script>') },
  { name: 'logo.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') },
];

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

/** Serves the uploaded png as real image bytes; the mock stores uploads as text. */
async function serveRealPng(page: Page): Promise<void> {
  await page.route('**/v1/shared-files/uploads/**/*photo.png', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 });
  });
}

async function sendFiles(page: Page): Promise<void> {
  await page.route('**/v1/messages', (route) =>
    route.fulfill({ status: 202, json: { eventId: 'ev-attach-1' } }),
  );
  await signInWithStream(page);
  await page.getByTestId('composer-file-input').setInputFiles(FILES);
  const send = page.getByRole('button', { name: 'Send' });
  await expect(send).toBeEnabled();
  await send.click();
}

test('shows a png as a thumbnail and html and svg as chips, never inline', async ({ page }) => {
  await serveRealPng(page);
  await sendFiles(page);
  const list = page.locator(THREAD_ROOT).getByRole('list', { name: 'Attachments' });
  await expect(list.getByRole('img', { name: 'photo.png' })).toBeVisible();
  await expect(list.getByRole('button', { name: 'page.html' })).toBeVisible();
  await expect(list.getByRole('button', { name: 'logo.svg' })).toBeVisible();
  await expect(list.locator('img')).toHaveCount(1);
  await expect(page.locator(THREAD_ROOT).locator('.turn-user .turn-bubble')).toHaveCount(0);
  await expectNoSeriousViolations(page, THREAD_ROOT);
});

test('a chip downloads with Enter and the page does not navigate', async ({ page }) => {
  await serveRealPng(page);
  await sendFiles(page);
  const chip = page.getByRole('button', { name: 'page.html' });
  await chip.focus();
  const download = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  expect((await download).suggestedFilename()).toContain('page.html');
  await expect(page.locator('.chat-header-name')).toBeVisible();
});
