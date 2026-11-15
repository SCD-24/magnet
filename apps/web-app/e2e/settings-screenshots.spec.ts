import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { SETTINGS_PAGES } from '../src/settings/settingsRoutes';
import { signIn } from './support/a11y';
import { settingsNav } from './support/settings';
import { MENU_TRIGGER } from './support/visual';

const WIDTHS = [1280, 375];
const HEIGHT = 900;
const OUT_DIR = fileURLToPath(new URL('../test-results/settings-redesign', import.meta.url));

test.skip(
  process.env.E2E_SETTINGS_SHOTS !== '1',
  'set E2E_SETTINGS_SHOTS=1 to take review screenshots',
);
test.use({ colorScheme: 'light' });

/** Opens one settings page and waits for the settings sidebar. */
async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(settingsNav(page)).toBeVisible();
}

test('settings pages, full-page screenshots', async ({ page }) => {
  test.setTimeout(180_000);
  mkdirSync(OUT_DIR, { recursive: true });
  await signIn(page);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: HEIGHT });
    for (const { id, path } of SETTINGS_PAGES) {
      await open(page, path);
      await page.screenshot({ path: `${OUT_DIR}/${id}-${width}.png`, fullPage: true });
    }
  }
});

/** A running shared computer with two agents (`SharedComputerStatus`), as `GET /v1/computer` sends it. */
const RUNNING_COMPUTER = {
  exists: true,
  vm_id: 'vm-shared',
  state: 'RUNNING',
  version: 4,
  agents: [
    { id: 'A1', handle: 'atlas', name: 'Atlas' },
    { id: 'A2', handle: 'nova', name: 'Nova' },
  ],
  programs_running: false,
  root_agents: [],
};
const NO_PACKAGES = { approved: [], offer: null, shared: true, autoReinstall: true };

/** Answers GET `glob` with a JSON body; other methods go on to the mock server. */
async function stubGet(page: Page, glob: string, body: unknown): Promise<void> {
  await page.route(glob, (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          json: body,
          headers: { 'access-control-allow-origin': '*' },
        })
      : route.fallback(),
  );
}

test('settings states, full-page screenshots', async ({ page }) => {
  test.setTimeout(180_000);
  mkdirSync(OUT_DIR, { recursive: true });
  await stubGet(page, '**/v1/computer', RUNNING_COMPUTER);
  await stubGet(page, '**/v1/computer/packages', NO_PACKAGES);
  await stubGet(page, '**/v1/admin/users?*', { users: [] });
  await signIn(page);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: HEIGHT });
    const shot = (name: string) =>
      page.screenshot({ path: `${OUT_DIR}/${name}-${width}.png`, fullPage: true });

    if (width < 700) await page.getByRole('button', { name: 'Open agent list' }).click();
    await page.getByRole('button', { name: MENU_TRIGGER }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    await shot('account-menu-open');
    await page.keyboard.press('Escape');

    await open(page, '/settings/shared-computer');
    await expect(page.getByText('Atlas').first()).toBeVisible();
    await shot('shared-computer-running');

    await open(page, '/settings/people');
    await expect(page.getByText('No one is waiting for approval.')).toBeVisible();
    await shot('people-empty');

    await open(page, '/settings/lessons');
    await page.getByRole('tab', { name: 'Advanced' }).click();
    const thresholds = page.getByRole('heading', { name: 'Learning thresholds' });
    await expect(thresholds).toBeVisible();
    await thresholds.scrollIntoViewIfNeeded();
    await shot('lessons-learning-thresholds');
    if (width < 700) {
      const scroller = page.getByRole('region', { name: 'Learning thresholds table' });
      await scroller.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
      });
      await expect
        .poll(() => scroller.evaluate((el) => el.scrollLeft + el.clientWidth >= el.scrollWidth - 1))
        .toBe(true);
      await shot('lessons-learning-thresholds-scrolled');
    }

    await page.goto('/');
  }
});

test('settings dark theme and keyboard focus screenshots', async ({ page }) => {
  test.setTimeout(120_000);
  mkdirSync(OUT_DIR, { recursive: true });
  await signIn(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 375, height: HEIGHT });
  for (const id of ['tools', 'shared-computer']) {
    await open(page, `/settings/${id}`);
    await page.screenshot({ path: `${OUT_DIR}/${id}-dark-375.png`, fullPage: true });
  }

  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1280, height: HEIGHT });
  await open(page, '/settings/tools');
  const heading = page.getByRole('heading', { level: 1, name: 'Tools' });
  await expect(heading).toBeVisible();
  // A key press first, so the browser treats the next focus as keyboard focus (:focus-visible).
  await page.keyboard.press('Shift');
  await heading.focus();
  await page.screenshot({ path: `${OUT_DIR}/tools-focus-heading-1280.png` });
  const toggle = '[role="switch"], input[type="checkbox"]';
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab');
    if (await page.evaluate((s) => document.activeElement?.matches(s) ?? false, toggle)) break;
  }
  await expect(page.locator(`:is(${toggle}):focus-visible`)).toHaveCount(1);
  await page.screenshot({ path: `${OUT_DIR}/tools-focus-toggle-1280.png` });
});
