import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mockUrl } from '../mock/http';
import { FIXED_TIME } from '../mock/ids';
import { ACCESS_TOKEN } from '../mock/oidc';
import { signInWithStream, type PushEvent } from './a11y';

export const MOCK_URL = mockUrl();

export const AGENT_HANDLE = 'triage-bot';

export const USERNAME = 'e2e-user';

export const MENU_TRIGGER = `Account menu for ${USERNAME}`;

const MOBILE_PROJECT = /mobile/;

export function isMobileProject(projectName: string): boolean {
  return MOBILE_PROJECT.test(projectName);
}

export interface OpenOptions {
  thread?: boolean | 'full' | 'long';
  agents?: 'two';
}

export function useFixedClock(): void {
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(FIXED_TIME);
  });
}

async function resetMock(request: APIRequestContext, options: OpenOptions): Promise<void> {
  expect((await request.post(`${MOCK_URL}/__mock/reset`)).ok()).toBe(true);
  const { thread, agents } = options;
  if (!thread && !agents) return;
  const data = { ...(thread ? { thread } : {}), ...(agents ? { agents } : {}) };
  expect((await request.post(`${MOCK_URL}/__mock/seed`, { data })).ok()).toBe(true);
}

export async function openApp(
  page: Page,
  request: APIRequestContext,
  options: OpenOptions = {},
): Promise<PushEvent> {
  await resetMock(request, options);
  return signInWithStream(page);
}

export async function sendMessage(page: Page, text: string): Promise<string> {
  const posted = page.waitForRequest(
    (req) => req.method() === 'POST' && req.url().endsWith('/v1/messages'),
  );
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill(text);
  await box.press('Enter');
  const body = (await posted).postDataJSON() as { threadId: string };
  await expect(page.locator('.turn-user')).toHaveCount(1);
  return body.threadId;
}

export async function deliverHistory(
  request: APIRequestContext,
  push: PushEvent,
  threadId: string,
): Promise<void> {
  const response = await request.get(`${MOCK_URL}/v1/threads/${threadId}/events`, {
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
  });
  expect(response.ok()).toBe(true);
  const { events } = (await response.json()) as { events: Parameters<PushEvent>[0][] };
  events.forEach((event) => push(event));
}

async function fontsLoaded(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await document.fonts.ready;
  });
}

const STABLE_FRAMES = 5;

export async function threadScrollSettled(page: Page): Promise<void> {
  await page.getByRole('region', { name: 'Chat history' }).evaluate(
    (el, frames) =>
      new Promise<void>((resolve) => {
        let last = '';
        let stable = 0;
        const tick = (): void => {
          const now = `${String(el.scrollTop)}/${String(el.scrollHeight)}/${String(el.clientHeight)}`;
          stable = now === last ? stable + 1 : 0;
          last = now;
          if (stable >= frames && el.scrollHeight - el.scrollTop - el.clientHeight > 0) {
            el.scrollTop = el.scrollHeight;
            stable = 0;
          }
          if (stable >= frames) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    STABLE_FRAMES,
  );
}

export async function expectScreen(
  page: Page,
  name: string,
  options: { keepPointer?: boolean } = {},
): Promise<void> {
  await fontsLoaded(page);
  if (!options.keepPointer) await page.mouse.move(0, 0);
  await expect(page).toHaveScreenshot(`${name}.png`);
}

export async function expectRegion(page: Page, region: Locator, name: string): Promise<void> {
  await fontsLoaded(page);
  await page.mouse.move(0, 0);
  await expect(region).toHaveScreenshot(`${name}.png`);
}
