import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mockUrl } from '../mock/http';
import { FIXED_TIME } from '../mock/ids';
import { ACCESS_TOKEN } from '../mock/oidc';
import { signInWithStream, type PushEvent } from './a11y';

/** Mock API control origin; E2E_MOCK_PORT overrides the default port when a stale server holds it. */
export const MOCK_URL = mockUrl();

/** Handle of the fixture agent served by the mock API (set-model.200.json). */
export const AGENT_HANDLE = 'triage-bot';

/** Username served by GET /v1/me of the mock API. */
export const USERNAME = 'e2e-user';

/** Accessible name of the account menu trigger for the signed-in user. */
export const MENU_TRIGGER = `Account menu for ${USERNAME}`;

const MOBILE_PROJECT = /mobile/;

/**
 * Whether a Playwright project name is one of the mobile visual projects.
 * @param projectName - the running project's name.
 * @returns true for mobile projects.
 */
export function isMobileProject(projectName: string): boolean {
  return MOBILE_PROJECT.test(projectName);
}

/** Options of openApp. */
export interface OpenOptions {
  /**
   * Seed the fixture thread before loading the app: true lists a pending approval, 'full' also
   * serves the whole fixture thread history (see deliverHistory).
   */
  thread?: boolean | 'full' | 'long';
  /** List a second agent (agent-2, @second-bot) next to the fixture agent. */
  agents?: 'two';
}

/**
 * Freezes the page clock at FIXED_TIME so every relative time and timestamp the app computes
 * reads the same on each run. Registers a beforeEach hook; call it once at the top of a visual spec.
 */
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

/**
 * Resets the mock API and signs in with a controllable live stream. The app's own fonts
 * (@fontsource woff2 files bundled by the app) load through expectScreen's wait on fonts.
 * @param page - the Playwright page.
 * @param request - request context used for the mock control routes.
 * @param options - what to seed first.
 * @returns a function that delivers an event on the live stream.
 */
export async function openApp(
  page: Page,
  request: APIRequestContext,
  options: OpenOptions = {},
): Promise<PushEvent> {
  await resetMock(request, options);
  return signInWithStream(page);
}

/**
 * Sends a message from the composer and returns the id of the thread it started.
 * @param page - the Playwright page.
 * @param text - the message text.
 * @returns the new thread's id.
 */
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

/**
 * Delivers the thread history the mock serves for a thread ({ thread: 'full' }) on the live
 * stream, so it renders as it would after the agent worked.
 * @param request - request context used to read the mock's history.
 * @param push - delivers an event on the live stream.
 * @param threadId - thread to read the history of.
 */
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

/** Resolves once every font in use has loaded, including ones a late layout asked for. */
async function fontsLoaded(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await document.fonts.ready;
  });
}

/** Consecutive animation frames the scroll offset and content height must hold still for. */
const STABLE_FRAMES = 5;

/**
 * Resolves once the thread is at the latest message and its scroll position has held still
 * across consecutive animation frames, so a snapshot never catches the scroll-to-latest
 * part-way. No fixed sleeps: it counts frames and gives up only through the test timeout.
 * @param page - the Playwright page.
 */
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
            // A card that grew after the scroll-to-latest (its "Show more" button is measured
            // late) leaves the view a few px short; settle on the latest message, as a reader would.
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

/**
 * Asserts the viewport matches the baseline of the named screen once fonts are loaded and the
 * pointer is parked away from any hover state.
 * @param page - the Playwright page.
 * @param name - baseline name, without extension.
 * @param options - keepPointer leaves the pointer where it is, for hover states.
 */
export async function expectScreen(
  page: Page,
  name: string,
  options: { keepPointer?: boolean } = {},
): Promise<void> {
  await fontsLoaded(page);
  if (!options.keepPointer) await page.mouse.move(0, 0);
  await expect(page).toHaveScreenshot(`${name}.png`);
}

/**
 * Asserts one element matches the baseline of the named region, with the pointer parked away.
 * @param page - the Playwright page.
 * @param region - the element to capture.
 * @param name - baseline name, without extension.
 */
export async function expectRegion(page: Page, region: Locator, name: string): Promise<void> {
  await fontsLoaded(page);
  await page.mouse.move(0, 0);
  await expect(region).toHaveScreenshot(`${name}.png`);
}
