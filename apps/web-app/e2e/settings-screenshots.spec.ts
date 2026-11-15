import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { SETTINGS_PAGES } from '../src/settings/settingsRoutes';
import { signIn } from './support/a11y';
import { settingsNav } from './support/settings';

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
