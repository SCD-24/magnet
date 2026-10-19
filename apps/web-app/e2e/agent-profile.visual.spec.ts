import { expect, test } from '@playwright/test';
import { openApp, expectRegion, useFixedClock } from './support/visual';

const PANEL_NAME = '@triage-bot details';

// The visual projects pin the time zone and locale; the clock is frozen here.
useFixedClock();

test.describe('agent profile snapshots', () => {
  test('agent-profile-read', async ({ page, request }) => {
    await openApp(page, request);
    await page.locator('.chat-header-toggle').click();
    const panel = page
      .getByRole('complementary', { name: PANEL_NAME })
      .or(page.getByRole('dialog', { name: PANEL_NAME }));
    await expect(panel).toBeVisible();
    await expectRegion(page, panel.getByRole('region', { name: 'Profile' }), 'agent-profile-read');
  });

  test('agent-profile-edit', async ({ page, request }) => {
    await openApp(page, request);
    await page.locator('.chat-header-toggle').click();
    const panel = page
      .getByRole('complementary', { name: PANEL_NAME })
      .or(page.getByRole('dialog', { name: PANEL_NAME }));
    const section = panel.getByRole('region', { name: 'Profile' });
    await section.getByRole('button', { name: 'Edit profile' }).click();
    await section.getByRole('textbox', { name: /^Title/ }).fill('');
    await expect(section.getByRole('alert')).toBeVisible();
    await expectRegion(page, section, 'agent-profile-edit');
  });

  test('agent-profile-read-clamped', async ({ page, request }) => {
    await openApp(page, request);
    await page.locator('.chat-header-toggle').click();
    const panel = page
      .getByRole('complementary', { name: PANEL_NAME })
      .or(page.getByRole('dialog', { name: PANEL_NAME }));
    const section = panel.getByRole('region', { name: 'Profile' });
    await section.getByRole('button', { name: 'Edit profile' }).click();
    const rules = Array.from({ length: 10 }, (_, i) => `Rule ${i + 1}: keep replies short.`);
    await section.getByRole('textbox', { name: /^Instructions/ }).fill(rules.join('\n'));
    await section.getByRole('button', { name: 'Save profile' }).click();
    await expect(section.getByRole('button', { name: 'Show all' })).toBeVisible();
    // the live region shows Profile saved for four seconds; wait it out so the shot is stable
    await expect(section.getByRole('status')).toBeEmpty({ timeout: 8000 });
    await expectRegion(page, section, 'agent-profile-read-clamped');
  });
});
