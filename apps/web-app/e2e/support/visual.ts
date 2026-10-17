import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { signIn } from './a11y';

/** Mock API control origin; the port can be overridden when 4010 is taken by a stale server. */
const MOCK_PORT = process.env.E2E_MOCK_PORT ?? '4010';
export const MOCK_URL = `http://localhost:${MOCK_PORT}`;

/** Handle of the fixture agent served by the mock API (set-model.200.json). */
export const AGENT_HANDLE = 'triage-bot';

/** Username served by GET /v1/me of the mock API. */
export const USERNAME = 'e2e-user';

const MOBILE_PROJECT = /mobile/;

/**
 * Fonts every machine has (Playwright's `install --with-deps` installs Liberation), so a baseline
 * does not depend on which of Inter, Space Grotesk or JetBrains Mono the host happens to carry.
 * Only the test page is affected; the app's own stylesheet is untouched.
 */
const FONT_OVERRIDE = `:root:root {
  --font-family: 'Liberation Sans', Arial, sans-serif;
  --font-display: 'Liberation Sans', Arial, sans-serif;
  --font-mono: 'Liberation Mono', 'Courier New', monospace;
}`;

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
  /** Seed the fixture thread (a pending approval) before loading the app. */
  thread?: boolean;
}

/**
 * Installs the shared font override on the page so screenshots do not depend on host fonts.
 * @param page - the Playwright page.
 */
export async function installStableFonts(page: Page): Promise<void> {
  await page.addInitScript((css) => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = css;
      document.head.append(style);
    });
  }, FONT_OVERRIDE);
}

async function resetMock(request: APIRequestContext, thread: boolean): Promise<void> {
  expect((await request.post(`${MOCK_URL}/__mock/reset`)).ok()).toBe(true);
  if (!thread) return;
  expect((await request.post(`${MOCK_URL}/__mock/seed`, { data: { thread } })).ok()).toBe(true);
}

/**
 * Resets the mock API, installs the shared font override and signs in.
 * @param page - the Playwright page.
 * @param request - request context used for the mock control routes.
 * @param options - what to seed first.
 */
export async function openApp(
  page: Page,
  request: APIRequestContext,
  options: OpenOptions = {},
): Promise<void> {
  await resetMock(request, options.thread ?? false);
  await installStableFonts(page);
  await signIn(page);
}

/**
 * Asserts the viewport matches the baseline of the named screen once fonts are loaded and the
 * pointer is parked away from any hover state.
 * @param page - the Playwright page.
 * @param name - baseline name, without extension.
 */
export async function expectScreen(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await expect(page).toHaveScreenshot(`${name}.png`);
}
