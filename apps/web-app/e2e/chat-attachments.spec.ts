import { expect, test, type Page } from '@playwright/test';
import { expectNoSeriousViolations, resubscribed, signInWithStream } from './support/a11y';
import { MOCK_URL } from './support/visual';

const THREAD_ROOT = '.thread';
const LINE = `${'p'.repeat(99)}\n`;
const PASTED = LINE.repeat(200);
const PASTE_LABEL = 'Pasted text, 20,000 characters, 200 lines';
const MIB = 1024 * 1024;
const OPEN_LIMIT_MS = 3000;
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

/** Puts text on the clipboard and pastes it into the message box with the keyboard. */
async function pasteIntoComposer(page: Page, text: string): Promise<void> {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate((value) => navigator.clipboard.writeText(value), text);
  await page.getByRole('textbox', { name: 'Message' }).focus();
  await page.keyboard.press('ControlOrMeta+V');
}

/** Pastes 20k characters, sends them and checks the posted message carries the paste. */
async function pasteAndSend(page: Page): Promise<void> {
  await page.route('**/v1/messages', (route) =>
    route.fulfill({ status: 202, json: { eventId: 'ev-paste-1' } }),
  );
  await pasteIntoComposer(page, PASTED);
  await expect(page.getByRole('listitem', { name: PASTE_LABEL })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('');
  const send = page.getByRole('button', { name: 'Send', exact: true });
  await expect(send).toBeEnabled();
  const posted = page.waitForRequest('**/v1/messages');
  await send.click();
  expect((await posted).postDataJSON()).toMatchObject({
    attachments: [{ source: 'paste', mediaType: 'text/plain', size: PASTED.length }],
  });
}

test('a long paste in a 1:1 chat becomes a chip and is sent as a paste', async ({ page }) => {
  await signInWithStream(page);
  await pasteAndSend(page);
});

test('a long paste in a room becomes a chip and is sent as a paste', async ({ page, request }) => {
  await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
  await signInWithStream(page);
  await resubscribed(page, async () => {
    const rooms = page.getByRole('list', { name: 'Rooms' });
    await rooms.getByRole('button', { name: /Launch plan/ }).click();
    await expect(page.getByRole('region', { name: 'Room Launch plan' })).toBeVisible();
  });
  await pasteAndSend(page);
});

test('a paste chip is viewed and removed with the keyboard', async ({ page }) => {
  await signInWithStream(page);
  await pasteIntoComposer(page, PASTED);
  const view = page.getByRole('button', { name: `View ${PASTE_LABEL}` });
  await view.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Pasted text' });
  await expect(dialog.getByRole('textbox', { name: PASTE_LABEL })).toHaveValue(PASTED);
  await expectNoSeriousViolations(page, '.paste-viewer');
  for (let i = 0; i < 3; i += 1) {
    await page.keyboard.press('Tab');
    await expect(dialog.locator(':focus')).toHaveCount(1);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(view).toBeFocused();
  await expectNoSeriousViolations(page, '.composer');
  await page.getByRole('button', { name: /^Remove pasted-text/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeFocused();
});

for (const [shape, text] of [
  ['many lines', LINE.repeat(Math.floor(MIB / LINE.length))],
  ['one line', 'p'.repeat(MIB)],
] as const) {
  test(`a 1 MiB paste of ${shape} opens without freezing`, async ({ page }) => {
    await signInWithStream(page);
    await pasteIntoComposer(page, text);
    const started = Date.now();
    await page.getByRole('button', { name: /^View Pasted text/ }).click();
    await expect(page.getByRole('dialog', { name: 'Pasted text' })).toBeVisible();
    // A frame after opening proves the main thread is free again.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const elapsed = Date.now() - started;
    test.info().annotations.push({ type: 'open-close-ms', description: String(elapsed) });
    console.log(`1 MiB ${shape}: open and close ${String(elapsed)} ms`);
    expect(elapsed).toBeLessThan(OPEN_LIMIT_MS);
  });
}
