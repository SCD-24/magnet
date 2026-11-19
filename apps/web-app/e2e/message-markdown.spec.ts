import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors } from './support/a11y';
import {
  CODE_REPLY,
  CODE_REPLY_BLOCK,
  FORMATTED_REPLY,
  openReplyApp,
  sendAndReply,
  type ReplyApp,
} from './support/markdown';
import { MOCK_URL } from './support/visual';
const AGENT_BUBBLE = '.turn-agent:not(.turn-streaming) .turn-bubble';
const LIVE_REGION = '.thread [aria-live="polite"]';
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const MIN_TOUCH_TARGET = 44;
const COLUMNS = 14;
const LONG_LINE = 'x'.repeat(240);
const SENTINEL_IMAGE = 'https://img.example.test/sentinel.png';

function clipboard(page: Page): Promise<string> {
  return page.evaluate(() => navigator.clipboard.readText());
}

function opacity(locator: Locator): Promise<string> {
  return locator.evaluate((node) => getComputedStyle(node).opacity);
}

/** aria-label of the focused element (empty when it has none). */
function focusedLabel(page: Page): Promise<string> {
  return page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '');
}

async function setUp(page: Page, reply: string): Promise<{ app: ReplyApp; errors: string[] }> {
  const errors = collectPageErrors(page);
  const app = await openReplyApp(page);
  await sendAndReply(page, app, reply);
  return { app, errors };
}

function renderingTests(): void {
  test('formatted reply renders as elements, with unsafe links as plain text', async ({ page }) => {
    const { errors } = await setUp(page, FORMATTED_REPLY);
    const bubble = page.locator(AGENT_BUBBLE);
    await expect(bubble.getByRole('heading', { level: 3, name: 'Release plan' })).toBeVisible();
    await expect(bubble.getByRole('heading', { level: 4, name: 'Steps' })).toBeVisible();
    await expect(bubble.getByRole('table')).toBeVisible();
    await expect(bubble.locator('blockquote')).toHaveText('quoted');
    await expect(bubble.locator('input[type="checkbox"]')).toHaveCount(2);
    const link = bubble.getByRole('link', { name: /docs/ });
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    await expect(bubble.locator('a[href^="javascript:"]')).toHaveCount(0);
    await expect(bubble).toContainText('bad link');
    expect(errors).toEqual([]);
  });

  test('markdown image is never fetched', async ({ page }) => {
    const requested: string[] = [];
    let sentinelRouted!: () => void;
    const sentinel = new Promise<void>((resolve) => {
      sentinelRouted = resolve;
    });
    await page.route('https://img.example.test/**', async (route) => {
      const url = route.request().url();
      requested.push(url);
      if (url === SENTINEL_IMAGE) sentinelRouted();
      await route.abort();
    });
    const text = 'Here:\n\n![diagram](https://img.example.test/pixel.png)';
    const { errors } = await setUp(page, text);
    const bubble = page.locator(AGENT_BUBBLE);
    await expect(bubble.getByRole('link', { name: /Image: diagram/ })).toBeVisible();
    await expect(bubble.locator('img')).toHaveCount(0);
    // A sentinel image fetched after the render: once it arrives, any earlier fetch would have too.
    await page.evaluate((src) => {
      new Image().src = src;
    }, SENTINEL_IMAGE);
    await sentinel;
    expect(requested).toEqual([SENTINEL_IMAGE]);
    expect(errors).toEqual([]);
  });

  test('user text with asterisks stays literal', async ({ page }) => {
    const errors = collectPageErrors(page);
    const app = await openReplyApp(page);
    await app.send('**not bold** and `code`');
    const mine = page.locator('.turn-user .turn-bubble');
    await expect(mine).toContainText('**not bold**');
    await expect(mine.locator('strong')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('code block uses the bundled mono font', async ({ page }) => {
    const { errors } = await setUp(page, CODE_REPLY);
    const code = page.locator(`${AGENT_BUBBLE} pre.turn-code code`);
    await expect(code).toBeVisible();
    const style = await code.evaluate((node) => {
      const computed = getComputedStyle(node);
      return { family: computed.fontFamily, size: computed.fontSize };
    });
    expect(style.family).toMatch(/^"?JetBrains Mono"?/);
    expect(style.size).toBe('13px');
    expect(await page.evaluate(() => document.fonts.check('500 13px "JetBrains Mono"'))).toBe(true);
    expect(errors).toEqual([]);
  });
}

function copyTests(): void {
  test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

  test('copies a code block', async ({ page }) => {
    const { errors } = await setUp(page, CODE_REPLY);
    const button = page.getByRole('button', { name: 'Copy sh code' });
    await button.click();
    expect(await clipboard(page)).toBe(CODE_REPLY_BLOCK);
    await expect(button.locator('.copy-button-label')).toHaveText('Copied');
    await expect(page.locator(LIVE_REGION)).toHaveText('Copied');
    await expect(button.locator('.copy-button-label')).toHaveText('Copy');
    expect(errors).toEqual([]);
  });

  test('copies the raw markdown of a reply', async ({ page }) => {
    const { errors } = await setUp(page, FORMATTED_REPLY);
    await page.getByRole('button', { name: 'Copy reply' }).click();
    expect(await clipboard(page)).toBe(FORMATTED_REPLY);
    await expect(page.locator(LIVE_REGION)).toHaveText('Copied');
    expect(errors).toEqual([]);
  });
}

function keyboardTests(): void {
  test('reply actions show on hover, on focus and on the latest reply', async ({ page }) => {
    const { app, errors } = await setUp(page, CODE_REPLY);
    app.reply('reply-2', 'Second reply.');
    await expect(page.locator(AGENT_BUBBLE)).toHaveCount(2);
    const rows = page.locator('.turn-agent .reply-actions');
    await page.mouse.move(0, 0);
    await expect.poll(() => opacity(rows.first())).toBe('0');
    expect(await opacity(rows.last())).toBe('1');
    await page.locator('.turn-agent').first().hover();
    await expect.poll(() => opacity(rows.first())).toBe('1');
    await page.mouse.move(0, 0);
    await expect.poll(() => opacity(rows.first())).toBe('0');
    await page.locator('.turn-agent pre').first().focus();
    await page.keyboard.press('Tab');
    expect(await focusedLabel(page)).toBe('Copy reply');
    await expect.poll(() => opacity(rows.first())).toBe('1');
    expect(errors).toEqual([]);
  });

  test('tab order: link → code copy → copy reply', async ({ page }) => {
    const { errors } = await setUp(page, CODE_REPLY);
    await page.getByRole('link', { name: /the docs/ }).focus();
    await page.keyboard.press('Tab');
    expect(await focusedLabel(page)).toBe('Copy sh code');
    await page.keyboard.press('Enter');
    await expect(page.locator(LIVE_REGION)).toHaveText(/Copied|Couldn't copy/);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    expect(await focusedLabel(page)).toBe('Copy reply');
    await page.keyboard.press('Space');
    await expect(page.locator(LIVE_REGION)).toHaveText(/Copied|Couldn't copy/);
    expect(errors).toEqual([]);
  });
}

function wideReply(): string {
  const row = (cell: string) => `| ${Array.from({ length: COLUMNS }, () => cell).join(' | ')} |`;
  const rule = `| ${Array.from({ length: COLUMNS }, () => '---').join(' | ')} |`;
  return `${row('column-heading')}\n${rule}\n${row('cell-value-long')}\n\n\`\`\`\n${LONG_LINE}\n\`\`\``;
}

function mobileTests(): void {
  test.use({ viewport: MOBILE_VIEWPORT, hasTouch: true });

  test('no horizontal page scroll at 390px', async ({ page }) => {
    const { errors } = await setUp(page, wideReply());
    const overflow = await page.evaluate(() => {
      const el = document.scrollingElement;
      return el ? el.scrollWidth - el.clientWidth : 0;
    });
    expect(overflow).toBeLessThanOrEqual(0);
    const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
    expect(coarse).toBe(true);
    for (const name of ['Copy code', 'Copy reply']) {
      const box = await page.getByRole('button', { name }).boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
      expect(box?.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
    }
    await expect(page.getByRole('region', { name: 'Table' })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

function firstRunTests(): void {
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });

  test('first-run Assistant reply renders as a list', async ({ page, request }) => {
    expect((await request.post(`${MOCK_URL}/__mock/reset`)).ok()).toBe(true);
    const seeded = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'new' } });
    expect(seeded.ok()).toBe(true);
    const errors = collectPageErrors(page);
    const app = await openReplyApp(page);
    await page.getByRole('button', { name: 'What can you help me with?' }).click();
    const composer = page.getByRole('textbox', { name: 'Message' });
    await expect(composer).toHaveValue('What can you help me with?');
    await composer.press('Enter');
    await expect(page.locator('.turn-user')).toHaveCount(1);
    app.reply(
      'reply-1',
      'I can help with:\n\n- Planning your day\n- Writing and editing\n- Research',
    );
    const items = page.locator(AGENT_BUBBLE).getByRole('listitem');
    await expect(items).toHaveCount(3);
    await expect(page.locator(AGENT_BUBBLE)).not.toContainText('- Planning');
    expect(errors).toEqual([]);
  });
}

test.describe('markdown replies', renderingTests);
test.describe('copy buttons', copyTests);
test.describe('keyboard and actions', keyboardTests);
test.describe('mobile', mobileTests);
test.describe('first run', firstRunTests);
