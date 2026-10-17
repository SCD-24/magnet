import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';

const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
const MENU_TRIGGER = 'Account menu for e2e-user';
/** Header buttons: the agent-panel toggle and the model badge. */
const HEADER_BUTTONS = 2;
const TAB_NAMES = ['Account', 'Appearance', 'About'];
const LOGIN_HEADING = 'Mock identity provider login';
const DESKTOP = { width: 1280, height: 800 };
/** Tablet width, where the rail is a 64px icon rail. */
const COLLAPSED = { width: 700, height: 800 };
const MOBILE = { width: 390, height: 844 };
/** The avatar must sit in this lowest fraction of the rail on desktop. */
const BOTTOM_FRACTION = 0.25;
/** Horizontal slack for the avatar being at the left of the rail. */
const LEFT_SLACK = 64;

const trigger = (page: Page): Locator => page.getByRole('button', { name: MENU_TRIGGER });
const menu = (page: Page): Locator => page.getByRole('menu');
const item = (page: Page, name: string): Locator => page.getByRole('menuitem', { name });

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (!found) throw new Error('element has no bounding box');
  return found;
}

async function expectOperable(page: Page): Promise<void> {
  await expect(trigger(page)).toBeVisible();
  await expect(trigger(page)).toBeInViewport();
  await trigger(page).click();
  await expect(menu(page)).toBeVisible();
  await expect(menu(page)).toBeInViewport({ ratio: 1 });
  await expect(item(page, 'Settings')).toBeVisible();
  await expect(item(page, 'Sign out')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
}

test('avatar button sits at the bottom-left of the agent rail', async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.setViewportSize(DESKTOP);
  await signIn(page);
  const rail = await box(page.getByRole('navigation', { name: 'Agents' }));
  const avatar = await box(trigger(page));
  expect(avatar.y + avatar.height).toBeGreaterThan(rail.y + rail.height * (1 - BOTTOM_FRACTION));
  expect(avatar.y + avatar.height).toBeLessThanOrEqual(rail.y + rail.height);
  expect(avatar.x - rail.x).toBeLessThan(LEFT_SLACK);
  await expectOperable(page);
  expect(errors).toEqual([]);
});

test('the header has no Settings or Sign out buttons', async ({ page }) => {
  await signIn(page);
  await expect(page.locator('.app-header')).toHaveCount(0);
  await expect(page.locator('.chat-header').getByRole('button')).toHaveCount(HEADER_BUTTONS);
  await expect(page.getByRole('button', { name: 'Settings' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign out' })).toHaveCount(0);
});

test('stays visible and operable with the icon rail', async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.setViewportSize(COLLAPSED);
  await signIn(page);
  await expect(page.locator('.rail-list')).toBeVisible();
  await expectOperable(page);
  expect(errors).toEqual([]);
});

test('is reachable in the agent drawer on a 390x844 viewport', async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.setViewportSize(MOBILE);
  await signIn(page);
  await expect(trigger(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Open agent list' }).click();
  await expectOperable(page);
  await expect(page.getByRole('dialog', { name: 'Agents' })).toBeVisible();
  expect(errors).toEqual([]);
});

for (const key of ['Enter', 'Space']) {
  test(`${key} opens the menu and aria-expanded follows`, async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false');
    await trigger(page).focus();
    await page.keyboard.press(key);
    await expect(menu(page)).toBeVisible();
    await expect(trigger(page)).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(menu(page)).toHaveCount(0);
    await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false');
    expect(errors).toEqual([]);
  });
}

test('click toggles the menu', async ({ page }) => {
  await signIn(page);
  await trigger(page).click();
  await expect(trigger(page)).toHaveAttribute('aria-expanded', 'true');
  await trigger(page).click();
  await expect(menu(page)).toHaveCount(0);
  await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false');
});

test('Escape closes the menu and returns focus to the avatar button', async ({ page }) => {
  await signIn(page);
  await trigger(page).click();
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
  await expect(trigger(page)).toBeFocused();
});

test('clicking outside closes the menu', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await trigger(page).click();
  await expect(menu(page)).toBeVisible();
  await page.locator('.chat-header-toggle').click();
  await expect(menu(page)).toHaveCount(0);
  await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false');
  expect(errors).toEqual([]);
});

async function openSettings(page: Page): Promise<Locator> {
  await signIn(page);
  await trigger(page).click();
  await item(page, 'Settings').click();
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('Settings item opens the modal with every tab reachable', async ({ page }) => {
  const errors = collectPageErrors(page);
  const dialog = await openSettings(page);
  const sections = dialog.getByRole('tablist', { name: 'Settings sections' });
  await expect(sections.getByRole('tab')).toHaveText(TAB_NAMES);
  for (const name of TAB_NAMES) {
    await dialog.getByRole('tab', { name, exact: true }).click();
    await expect(dialog.getByRole('tab', { name, exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(dialog.getByRole('tabpanel', { name })).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test('closing settings with the X returns focus to the avatar button', async ({ page }) => {
  await openSettings(page);
  await page.getByRole('button', { name: 'Close settings' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(trigger(page)).toBeFocused();
});

test('closing settings with Escape returns focus to the avatar button', async ({ page }) => {
  await openSettings(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(trigger(page)).toBeFocused();
});

async function storageKeys(page: Page): Promise<string[]> {
  return page.evaluate(() => [
    ...Object.keys(localStorage).map((key) => `local:${key}`),
    ...Object.keys(sessionStorage).map((key) => `session:${key}`),
  ]);
}

async function mockLogouts(page: Page) {
  const response = await page.request.get(`${MOCK_URL}/__mock/logouts`);
  return ((await response.json()) as { logouts: Record<string, string | null>[] }).logouts;
}

async function signOut(page: Page): Promise<void> {
  await signIn(page);
  await expect
    .poll(() => storageKeys(page))
    .toContain(`session:oidc.user:${MOCK_URL}/oidc:magnet-web-e2e`);
  await trigger(page).click();
  await item(page, 'Sign out').click();
  await expect(page.getByRole('heading', { name: LOGIN_HEADING })).toBeVisible();
}

/** Reads the app origin's storage from a static JSON file, which never boots the app (no sign-in). */
async function storageAfterSignOut(page: Page): Promise<string[]> {
  await page.goto('/healthz.json');
  return storageKeys(page);
}

/** Restores the mock IdP session so later specs still sign in silently. */
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test('sign out ends the IdP session and clears stored tokens', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signOut(page);
  const logouts = await mockLogouts(page);
  expect(logouts).toHaveLength(1);
  expect(logouts[0]?.id_token_hint).toBeTruthy();
  expect(logouts[0]?.post_logout_redirect_uri).toBeTruthy();
  expect((await storageAfterSignOut(page)).filter((key) => key.includes('oidc.user:'))).toEqual([]);
  expect(errors).toEqual([]);
});

test('after sign-out a protected route redirects to sign-in with no agent data', async ({
  page,
}) => {
  await signOut(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: LOGIN_HEADING })).toBeVisible();
  await expect(page.locator('.chat-header-name')).toHaveCount(0);
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: LOGIN_HEADING })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('Back after sign-out does not restore the session', async ({ page }) => {
  await signOut(page);
  await page.goBack();
  await expect(page.getByRole('heading', { name: LOGIN_HEADING })).toBeVisible();
  await expect(page.locator('.chat-header-name')).toHaveCount(0);
  await expect(trigger(page)).toHaveCount(0);
});
