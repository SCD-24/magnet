import { expect, test } from '@playwright/test';
import { expectScreen, openApp, useFixedClock } from './support/visual';

const SHORTCUT = process.platform === 'darwin' ? 'Meta+k' : 'Control+k';

// The visual projects pin the time zone, locale and colour scheme; the clock is frozen here.
useFixedClock();

test.describe('quick switcher snapshots', () => {
  test('quick-switcher', async ({ page, request }) => {
    await openApp(page, request, { agents: 'two' });
    await page.keyboard.press(SHORTCUT);
    await expect(page.getByRole('option').first()).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Jump to' })).toBeFocused();
    await expectScreen(page, 'quick-switcher');
  });

  test('quick-switcher-no-results', async ({ page, request }) => {
    await openApp(page, request, { agents: 'two' });
    await page.keyboard.press(SHORTCUT);
    await page.getByRole('combobox', { name: 'Jump to' }).fill('zzzzqq');
    await expect(page.getByText('No results for “zzzzqq”')).toBeVisible();
    await expectScreen(page, 'quick-switcher-no-results');
  });
});
