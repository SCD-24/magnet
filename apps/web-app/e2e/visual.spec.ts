import { expect, test, type Page } from '@playwright/test';
import {
  AGENT_HANDLE,
  USERNAME,
  expectScreen,
  isMobileProject,
  openApp,
  type OpenOptions,
} from './support/visual';

const ROW_NAME = `@${AGENT_HANDLE}`;
const PANEL_NAME = `${ROW_NAME} details`;
/** Widest viewport where the rail lives in the header's drawer (MOBILE_MAX_WIDTH). */
const DRAWER_MAX_WIDTH = 639;

interface Screen {
  name: string;
  /** Mock state to seed before the app loads. */
  open?: OpenOptions;
  /** Not reachable on a phone-sized viewport (a long-press menu there needs the drawer). */
  desktopOnly?: boolean;
  /** Only exists on a phone-sized viewport. */
  mobileOnly?: boolean;
  /** Drives the app into the state to capture. */
  show: (page: Page) => Promise<void>;
}

function isDrawerLayout(page: Page): boolean {
  return (page.viewportSize()?.width ?? Infinity) <= DRAWER_MAX_WIDTH;
}

async function openDrawer(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Open agent list' }).click();
  await expect(page.getByRole('dialog', { name: 'Agents' })).toBeVisible();
}

async function openAccountMenu(page: Page): Promise<void> {
  if (isDrawerLayout(page)) await openDrawer(page);
  await page.getByRole('button', { name: `Account menu for ${USERNAME}` }).click();
  await expect(page.getByRole('menu')).toBeVisible();
}

async function openSettings(page: Page): Promise<void> {
  await openAccountMenu(page);
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
}

async function openPanel(page: Page): Promise<void> {
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel.or(page.getByRole('dialog', { name: PANEL_NAME }))).toBeVisible();
}

async function showMain(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: `@${AGENT_HANDLE} is ready` })).toBeVisible();
}

async function showThread(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Needs your approval' })).toBeVisible();
}

async function showAppearance(page: Page): Promise<void> {
  await openSettings(page);
  await page.getByRole('tab', { name: 'Appearance', exact: true }).click();
  await expect(page.getByRole('tabpanel', { name: 'Appearance' })).toBeVisible();
}

async function showModelPicker(page: Page): Promise<void> {
  await openPanel(page);
  await page.getByRole('combobox', { name: 'Model' }).click();
  await expect(page.getByRole('listbox')).toBeVisible();
}

async function showDrawer(page: Page): Promise<void> {
  await openDrawer(page);
  await expect(
    page.getByRole('dialog', { name: 'Agents' }).getByRole('button', { name: ROW_NAME }),
  ).toBeVisible();
}

async function showContextMenu(page: Page): Promise<void> {
  const nav = page.getByRole('navigation', { name: 'Agents' });
  await nav.getByRole('button', { name: ROW_NAME }).click({ button: 'right' });
  await expect(page.getByRole('menu')).toBeVisible();
}

/** The core screens, in the order of the visual spec's acceptance list. */
const SCREENS: Screen[] = [
  { name: 'main', show: showMain },
  { name: 'thread', open: { thread: true }, show: showThread },
  { name: 'account-menu', show: openAccountMenu },
  { name: 'settings', show: openSettings },
  { name: 'settings-appearance', show: showAppearance },
  { name: 'agent-panel', show: openPanel },
  { name: 'model-picker', show: showModelPicker },
  { name: 'context-menu', desktopOnly: true, show: showContextMenu },
  { name: 'drawer-open', mobileOnly: true, show: showDrawer },
];

test.describe('visual snapshots', () => {
  for (const screen of SCREENS) {
    test(screen.name, async ({ page, request }, testInfo) => {
      const mobile = isMobileProject(testInfo.project.name);
      test.skip(Boolean(screen.desktopOnly) && mobile);
      test.skip(Boolean(screen.mobileOnly) && !mobile);
      await openApp(page, request, screen.open);
      await screen.show(page);
      await expectScreen(page, screen.name);
    });
  }
});
