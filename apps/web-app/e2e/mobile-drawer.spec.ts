import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations, signIn } from './support/a11y';
import { AGENT_HANDLE, MENU_TRIGGER, MOCK_URL } from './support/visual';

const SECOND_HANDLE = 'second-bot';
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const DESKTOP_WIDTH = 1280;
const HEADER_HEIGHT = 56;
const TAP_TARGET = 44;
/** The drawer is 85vw up to 320px. */
const DRAWER_MAX_WIDTH = 320;
const TAB_PRESSES = 8;
const HALF = 2;
const SCRIM_EDGE_INSET = 4;
const SCRIM_CLICK = {
  x: MOBILE_VIEWPORT.width - SCRIM_EDGE_INSET,
  y: MOBILE_VIEWPORT.height / HALF,
};

const menuButton = (page: Page): Locator => page.getByRole('button', { name: 'Open agent list' });
const drawer = (page: Page): Locator => page.getByRole('dialog', { name: 'Agents' });
const nav = (page: Page): Locator => page.getByRole('navigation', { name: 'Agents' });

/** Whether the element holding focus is inside the given locator. */
function focusInside(container: Locator): Promise<boolean> {
  return container.evaluate((node) => node.contains(document.activeElement));
}

async function openDrawer(page: Page): Promise<void> {
  await menuButton(page).click();
  await expect(drawer(page)).toBeVisible();
  // The drawer's Escape and Tab handlers and its initial focus are set up in one effect pass after
  // it renders, so focus inside the drawer means a key press now reaches them.
  await expect.poll(() => focusInside(drawer(page))).toBe(true);
}

async function seedTwoAgents(page: Page): Promise<void> {
  const seeded = await page.request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
  expect(seeded.ok()).toBe(true);
}

async function pageOverflow(page: Page): Promise<number> {
  return page.evaluate(() => (document.scrollingElement?.scrollWidth ?? 0) - window.innerWidth);
}

test.use({ viewport: MOBILE_VIEWPORT });

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test('has a 56px header with a 44px menu button and no agent select', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  const header = await page.locator('.chat-header').boundingBox();
  expect(header?.height).toBe(HEADER_HEIGHT);
  const button = await menuButton(page).boundingBox();
  expect(button?.width).toBe(TAP_TARGET);
  expect(button?.height).toBe(TAP_TARGET);
  await expect(page.locator('.chat-header img.agent-avatar')).toBeVisible();
  await expect(page.locator('select')).toHaveCount(0);
  await expect(nav(page)).toHaveCount(0);
  expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
  expect(errors).toEqual([]);
});

test('opens a modal left drawer with focus on the selected agent', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await expect(menuButton(page)).toHaveAttribute('aria-expanded', 'false');
  await openDrawer(page);
  await expect(drawer(page)).toHaveAttribute('aria-modal', 'true');
  await expect(menuButton(page)).toHaveAttribute('aria-expanded', 'true');
  // The drawer slides in, so wait for it to settle against the left edge.
  await expect.poll(async () => (await drawer(page).boundingBox())?.x).toBe(0);
  const box = await drawer(page).boundingBox();
  expect(box?.width).toBeLessThanOrEqual(DRAWER_MAX_WIDTH);
  await expect(drawer(page).getByRole('button', { name: `@${AGENT_HANDLE}` })).toBeFocused();
  await expect(page.locator('.rail-drawer-scrim')).toBeVisible();
  expect(errors).toEqual([]);
});

test('Escape closes the drawer and returns focus to the menu button', async ({ page }) => {
  await signIn(page);
  await openDrawer(page);
  await page.keyboard.press('Escape');
  await expect(drawer(page)).toHaveCount(0);
  await expect(menuButton(page)).toBeFocused();
});

test('a scrim press closes the drawer and returns focus to the menu button', async ({ page }) => {
  await signIn(page);
  await openDrawer(page);
  await page.mouse.click(SCRIM_CLICK.x, SCRIM_CLICK.y);
  await expect(drawer(page)).toHaveCount(0);
  await expect(menuButton(page)).toBeFocused();
});

test('selecting an agent switches the header and closes the drawer', async ({ page }) => {
  const errors = collectPageErrors(page);
  await seedTwoAgents(page);
  await signIn(page);
  await expect(page.locator('.chat-header-name')).toHaveText(`@${AGENT_HANDLE}`);
  await openDrawer(page);
  await drawer(page)
    .getByRole('button', { name: `@${SECOND_HANDLE}` })
    .click();
  await expect(drawer(page)).toHaveCount(0);
  await expect(page.locator('.chat-header-name')).toHaveText(`@${SECOND_HANDLE}`);
  await expect(menuButton(page)).toBeFocused();
  expect(errors).toEqual([]);
});

test('traps Tab inside the open drawer', async ({ page }) => {
  await signIn(page);
  await openDrawer(page);
  for (let i = 0; i < TAB_PRESSES; i += 1) {
    await page.keyboard.press('Tab');
    expect(await focusInside(drawer(page))).toBe(true);
  }
});

test('Escape closes the account menu first and keeps the drawer open', async ({ page }) => {
  await signIn(page);
  await openDrawer(page);
  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(drawer(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer(page)).toHaveCount(0);
});

test('the account menu opens inside the viewport from the drawer', async ({ page }) => {
  await signIn(page);
  await openDrawer(page);
  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  await expect(page.getByRole('menu')).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('menuitem')).toHaveText(['Settings', /^Review/, 'Sign out']);
});

test('the open drawer has no serious accessibility violations', async ({ page }) => {
  await signIn(page);
  await openDrawer(page);
  await expectNoSeriousViolations(page, '.rail-drawer');
});

test('resizing past the mobile breakpoint closes the drawer', async ({ page }) => {
  await signIn(page);
  await openDrawer(page);
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: MOBILE_VIEWPORT.height });
  await expect(drawer(page)).toHaveCount(0);
  await expect(nav(page)).toBeVisible();
  await expect(menuButton(page)).toHaveCount(0);
});
