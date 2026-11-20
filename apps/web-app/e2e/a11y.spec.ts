import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations, signIn } from './support/a11y';
import { openLongThread, pushReply, scrollTo, threadRegion } from './support/long-thread';
import { FORMATTED_REPLY, openReplyApp, sendAndReply } from './support/markdown';
import { MOCK_SETTINGS_PAGES } from './support/settings';
import { MENU_TRIGGER, MOCK_URL } from './support/visual';
import type { SettingsRoute } from '../src/settings/settingsRoutes';

const PANEL_NAME = '@triage-bot details';
const ACCOUNT_ROOT = '.account';
const PANEL_ROOT = 'aside.agent-panel';
const SETTINGS_ROOT = '.settings-shell';
const DIALOG_ROOT = '[role="dialog"]';
const ROUTINE_COUNT = 4;

async function openMenu(page: Page): Promise<void> {
  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  await expect(page.getByRole('menu')).toBeVisible();
}

async function openPicker(page: Page): Promise<void> {
  await page.locator('.chat-header-model').click();
  await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Model' })).toBeVisible();
}

async function openRoutines(page: Page): Promise<Locator> {
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await panel.getByRole('tab', { name: 'Routines' }).click();
  const section = panel.getByRole('region', { name: 'Routines', exact: true });
  await expect(section.getByRole('listitem')).toHaveCount(ROUTINE_COUNT);
  return section;
}

async function openSettings(page: Page): Promise<void> {
  await openMenu(page);
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(page.getByRole('navigation', { name: 'Settings' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Account', level: 1 })).toBeVisible();
}

async function gotoSettingsPage(page: Page, route: SettingsRoute): Promise<void> {
  if (route.id !== 'account') {
    await page
      .getByRole('navigation', { name: 'Settings' })
      .getByRole('link', { name: route.label, exact: true })
      .click();
  }
  await expect(page.getByRole('heading', { name: route.label, level: 1 })).toBeVisible();
}

/** Test body that scans one settings page, then each of its in-page tabs. */
function settingsPageScan(route: SettingsRoute) {
  return async ({ page }: { page: Page }): Promise<void> => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openSettings(page);
    await gotoSettingsPage(page, route);
    await expectNoSeriousViolations(page, SETTINGS_ROOT);
    const tabs = page.locator(SETTINGS_ROOT).getByRole('tab');
    const count = await tabs.count();
    for (let index = 0; index < count; index += 1) {
      await tabs.nth(index).click();
      await expect(tabs.nth(index)).toHaveAttribute('aria-selected', 'true');
      await expectNoSeriousViolations(page, SETTINGS_ROOT);
    }
    expect(errors).toEqual([]);
  };
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe: settings pages (${scheme})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
    });

    for (const route of MOCK_SETTINGS_PAGES)
      test(`settings ${route.id} page`, settingsPageScan(route));
  });
}

function routinesTests(): void {
  test('agent panel with the Routines section collapsed', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openRoutines(page);
    await expectNoSeriousViolations(page, PANEL_ROOT);
    expect(errors).toEqual([]);
  });

  test('agent panel with a routine run history expanded', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const section = await openRoutines(page);
    const row = section.getByRole('listitem').first();
    await row.getByRole('button', { name: 'Run history' }).click();
    await expect(row.getByRole('button', { name: 'Open conversation' }).first()).toBeVisible();
    await expectNoSeriousViolations(page, PANEL_ROOT);
    expect(errors).toEqual([]);
  });
}

test.describe('axe: Routines section', routinesTests);

test.describe('axe: room members', () => {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
    await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'three' } });
  });

  test('room members popover and add view', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await page
      .getByRole('list', { name: 'Rooms' })
      .getByRole('button', { name: /Launch plan/ })
      .click();
    await page.getByRole('button', { name: /^Members, \d/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Room members' });
    await expectNoSeriousViolations(page, '.chat');
    await dialog.getByRole('button', { name: '+ Add agents' }).click();
    await expect(dialog.getByRole('checkbox', { name: /@qa-bot/ })).toBeVisible();
    await expectNoSeriousViolations(page, '.chat');
    expect(errors).toEqual([]);
  });
});

const PANEL_TABS = ['Overview', 'Routines', 'Computer'];

/** Test body that opens the agent panel on a tab and scans it with axe. */
function panelTabScan(tab: string) {
  return async ({ page }: { page: Page }): Promise<void> => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openPicker(page);
    await page.getByRole('tab', { name: tab }).click();
    await expect(page.getByRole('tabpanel', { name: tab })).toBeVisible();
    await expectNoSeriousViolations(page, PANEL_ROOT);
    expect(errors).toEqual([]);
  };
}

test.describe('axe: serious and critical violations', () => {
  test('model picker in the agent panel', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openPicker(page);
    await expectNoSeriousViolations(page, PANEL_ROOT);
    expect(errors).toEqual([]);
  });

  for (const tab of PANEL_TABS) test(`agent panel ${tab} tab`, panelTabScan(tab));

  test('avatar menu', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openMenu(page);
    await expect(page.getByRole('menuitem')).toHaveText(['Settings', 'Review', 'Sign out']);
    await expectNoSeriousViolations(page, ACCOUNT_ROOT);
    expect(errors).toEqual([]);
  });
});

test.describe('axe: long thread', () => {
  test('long thread, scrolled up with pill', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    const push = await openLongThread(page, request);
    await scrollTo(threadRegion(page), 0);
    await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
    pushReply(push, 1);
    await expect(page.getByRole('button', { name: 'Jump to 1 new message' })).toBeVisible();
    await expectNoSeriousViolations(page, '.thread-frame');
    expect(errors).toEqual([]);
  });
});

const QUICK_SWITCHER_ROOT = '[data-quick-switcher]';
const QUICK_SWITCHER_SHORTCUT = process.platform === 'darwin' ? 'Meta+k' : 'Control+k';

async function openSwitcher(page: Page): Promise<Locator> {
  await signIn(page);
  await page.keyboard.press(QUICK_SWITCHER_SHORTCUT);
  const field = page.getByRole('combobox', { name: 'Jump to' });
  await expect(field).toBeFocused();
  return field;
}

test.describe('axe: quick switcher', () => {
  test('quick switcher open (results)', async ({ page }) => {
    const errors = collectPageErrors(page);
    await openSwitcher(page);
    await expect(page.getByRole('option').first()).toBeVisible();
    await expectNoSeriousViolations(page, QUICK_SWITCHER_ROOT);
    expect(errors).toEqual([]);
  });

  test('quick switcher open (no results)', async ({ page }) => {
    const errors = collectPageErrors(page);
    const field = await openSwitcher(page);
    await field.fill('zzzzqq');
    await expect(page.getByText('No results for “zzzzqq”')).toBeVisible();
    await expectNoSeriousViolations(page, QUICK_SWITCHER_ROOT);
    expect(errors).toEqual([]);
  });
});

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe: markdown reply (${scheme})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
    });

    test('markdown reply', async ({ page }) => {
      const errors = collectPageErrors(page);
      await sendAndReply(page, await openReplyApp(page), FORMATTED_REPLY);
      await expectNoSeriousViolations(page, '.thread');
      expect(errors).toEqual([]);
    });
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe: agent profile (${scheme})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
    });

    test('agent profile read and edit modes', async ({ page }) => {
      const errors = collectPageErrors(page);
      await signIn(page);
      await page.locator('.chat-header-toggle').click();
      const panel = page.getByRole('complementary', { name: PANEL_NAME });
      const section = panel.getByRole('region', { name: 'Profile' });
      await expect(section).toBeVisible();
      await expectNoSeriousViolations(page, PANEL_ROOT);
      await section.getByRole('button', { name: 'Edit profile' }).click();
      await section.getByRole('textbox', { name: /^Title/ }).fill('');
      await expect(section.getByRole('alert')).toBeVisible();
      await expectNoSeriousViolations(page, PANEL_ROOT);
      expect(errors).toEqual([]);
    });

    test.describe('mobile edit', () => {
      test.use({ viewport: { width: 390, height: 844 } });

      test('agent profile edit mode in the full-screen sheet', async ({ page }) => {
        const errors = collectPageErrors(page);
        await signIn(page);
        await page.locator('.chat-header-toggle').click();
        const sheet = page.getByRole('dialog', { name: PANEL_NAME });
        const section = sheet.getByRole('region', { name: 'Profile' });
        await section.getByRole('button', { name: 'Edit profile' }).click();
        await expect(section.getByRole('textbox', { name: /^Title/ })).toBeFocused();
        await expectNoSeriousViolations(page, DIALOG_ROOT);
        await section.getByRole('textbox', { name: /^Title/ }).fill('');
        await expect(section.getByRole('alert')).toBeVisible();
        await expectNoSeriousViolations(page, DIALOG_ROOT);
        expect(errors).toEqual([]);
      });
    });
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe: shared file viewer (${scheme})`, () => {
    test.beforeEach(async ({ page, request }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await request.post(`${MOCK_URL}/__mock/reset`);
      await request.post(`${MOCK_URL}/__mock/shared-files`, {
        data: { files: [{ path: 'plan.md', content: '# Plan\n\n- [x] step one' }] },
      });
    });
    test.afterEach(async ({ request }) => {
      await request.post(`${MOCK_URL}/__mock/reset`);
    });

    test('markdown file, then edit mode', async ({ page }) => {
      const errors = collectPageErrors(page);
      await signIn(page);
      await page.getByRole('button', { name: 'Shared files' }).first().click();
      await page.getByRole('button', { name: 'plan.md', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Plan', exact: true })).toBeVisible();
      await expectNoSeriousViolations(page, 'section.file-view');
      await page.getByRole('button', { name: 'Edit' }).click();
      await expect(page.getByRole('textbox', { name: 'Contents of plan.md' })).toBeFocused();
      await expectNoSeriousViolations(page, 'section.file-view');
      expect(errors).toEqual([]);
    });
  });
}
