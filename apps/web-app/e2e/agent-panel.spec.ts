import { expect, test, type Locator, type Page } from '@playwright/test';

/** Handle of the fixture agent served by the mock API (set-model.200.json). */
const AGENT_HANDLE = 'triage-bot';
const PANEL_NAME = `@${AGENT_HANDLE} details`;
const SECOND_HANDLE = 'second-bot';
const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
const MOBILE_VIEWPORT = { width: 390, height: 844 };
/** Last viewport width where the panel is a modal sheet (useAgentPanel NARROW_QUERY). */
const NARROW_MAX_WIDTH = 639;
const WIDE_MIN_WIDTH = NARROW_MAX_WIDTH + 1;
const VIEWPORT_HEIGHT = 844;
const TABLET_WIDTH = 800;
const MAC_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const LOGO_SRC = /\/brand\/logo-agent-[\w-]+\.svg$/;
const TAB_PRESSES = 6;
const PLACEHOLDER_COUNT = 1;
const PANEL_WIDTH = 360;
const HEADER_HEIGHT = 56;
const CLOSE_SIZE = 32;

/** Records uncaught page errors so the test can assert there were none. */
function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** Signs in through the stubbed OIDC provider and waits for the chat header. */
async function signIn(page: Page): Promise<void> {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
  await expect(page.locator('.chat-header-name')).toBeVisible();
}

/** Opens the desktop panel from the header toggle; returns the trigger. */
async function openPanel(page: Page): Promise<Locator> {
  const trigger = page.locator('.chat-header-toggle');
  await trigger.click();
  await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
  return trigger;
}

/** Whether the element holding focus is inside the given locator. */
function focusInside(container: Locator): Promise<boolean> {
  return container.evaluate((node) => node.contains(document.activeElement));
}

function desktopCloseTests(): void {
  test('opens from the header toggle and closes with the X, restoring focus', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const trigger = page.locator('.chat-header-toggle');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await trigger.click();
    await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await page.getByRole('button', { name: 'Close agent panel' }).click();
    await expect(page.getByRole('complementary', { name: PANEL_NAME })).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(errors).toEqual([]);
  });

  test('Escape closes the panel and restores focus to the trigger', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const trigger = await openPanel(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('complementary', { name: PANEL_NAME })).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(errors).toEqual([]);
  });
}

function desktopOpenTests(): void {
  test('Control+Shift+I toggles the panel open and closed', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const panel = page.getByRole('complementary', { name: PANEL_NAME });
    await page.keyboard.press('Control+Shift+I');
    await expect(panel).toBeVisible();
    await page.keyboard.press('Control+Shift+I');
    await expect(panel).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('the model badge opens the panel', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await page.locator('.chat-header-model').click();
    await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

function badgeFocusTests(): void {
  test('Escape after opening from the badge returns focus to the badge', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const badge = page.locator('.chat-header-model');
    await badge.click();
    await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('complementary', { name: PANEL_NAME })).toHaveCount(0);
    await expect(badge).toBeFocused();
    await expect(page.locator('.chat-header-toggle')).not.toBeFocused();
    expect(errors).toEqual([]);
  });
}

function macShortcutTests(): void {
  test.use({ userAgent: MAC_USER_AGENT });

  test('Meta+Shift+I toggles the panel open and closed', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const panel = page.getByRole('complementary', { name: PANEL_NAME });
    await page.keyboard.press('Meta+Shift+I');
    await expect(panel).toBeVisible();
    await page.keyboard.press('Meta+Shift+I');
    await expect(panel).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

function placeholderTests(): void {
  test('shows Routines on its own tab with a Coming soon badge and Computer with its status', async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openPanel(page);
    const panel = page.getByRole('complementary', { name: PANEL_NAME });
    await expect(panel.getByRole('region', { name: 'Routines', exact: true })).toBeHidden();
    await panel.getByRole('tab', { name: 'Routines' }).click();
    const routines = panel.getByRole('region', { name: 'Routines', exact: true });
    await expect(routines.getByRole('heading', { name: 'Routines', exact: true })).toBeVisible();
    await expect(routines.getByText('Coming soon')).toBeVisible();
    await expect(routines.getByRole('button')).toHaveCount(0);
    await expect(routines.locator('[aria-expanded]')).toHaveCount(0);
    await expect(routines).toHaveCSS('border-left-width', '0px');
    await panel.getByRole('tab', { name: 'Computer' }).click();
    const computer = panel.getByRole('region', { name: 'Computer', exact: true });
    await expect(computer.getByRole('heading', { name: 'Computer', exact: true })).toBeVisible();
    await expect(computer.getByRole('status')).toBeVisible();
    await expect(computer.getByText('Coming soon')).toHaveCount(0);
    await expect(panel.getByText('Coming soon')).toHaveCount(PLACEHOLDER_COUNT);
    expect(errors).toEqual([]);
  });
}

function layoutTests(): void {
  test('is 360 wide with a 56px header, a ghost close button and 20px body padding', async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await signIn(page);
    await openPanel(page);
    const panel = page.getByRole('complementary', { name: PANEL_NAME });
    expect((await panel.boundingBox())?.width).toBe(PANEL_WIDTH);
    expect((await panel.locator('header').boundingBox())?.height).toBe(HEADER_HEIGHT);
    const close = panel.getByRole('button', { name: 'Close agent panel' });
    const box = await close.boundingBox();
    expect([box?.width, box?.height]).toEqual([CLOSE_SIZE, CLOSE_SIZE]);
    await expect(close).toHaveCSS('border-top-width', '1px');
    await expect(close).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
    await expect(panel.locator('.agent-panel-body')).toHaveCSS('padding-left', '20px');
    expect(errors).toEqual([]);
  });
}

function sectionTests(): void {
  test('separates the Notifications section from Model with a hairline', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openPanel(page);
    const section = page.getByRole('region', { name: `Notifications for @${AGENT_HANDLE}` });
    await expect(section).toHaveCSS('border-top-width', '1px');
    await expect(section).toHaveCSS('padding-top', '24px');
    await expect(section.getByRole('heading')).toHaveCSS('text-transform', 'uppercase');
    expect(errors).toEqual([]);
  });

  test('shows Save model only once the selection differs from the saved one', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openPanel(page);
    const save = page.getByRole('button', { name: 'Save model' });
    await expect(save).toBeHidden();
    await page.getByRole('combobox', { name: 'Model' }).click();
    await page.getByRole('option').nth(1).click();
    await expect(save).toBeVisible();
    expect(errors).toEqual([]);
  });
}

function mobilePlaceholderTests(): void {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('placeholder sections fit the sheet without horizontal overflow', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await page.locator('.chat-header-toggle').click();
    const dialog = page.getByRole('dialog', { name: PANEL_NAME });
    await dialog.getByRole('tab', { name: 'Computer' }).click();
    const heading = dialog.getByRole('heading', { name: 'Computer', exact: true });
    await expect(heading).toBeVisible();
    await expect(dialog.getByText('Coming soon')).toHaveCount(PLACEHOLDER_COUNT);
    const body = dialog.locator('.agent-panel-body');
    const overflow = await body.evaluate((node) => node.scrollWidth - node.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  });
}

function mobileTests(): void {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('opens as a full-width modal dialog, traps Tab and closes with Back', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const trigger = page.locator('.chat-header-toggle');
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: PANEL_NAME });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
    const box = await dialog.boundingBox();
    expect(box?.width).toBe(MOBILE_VIEWPORT.width);
    const back = page.getByRole('button', { name: 'Back to conversation' });
    await expect(back).toBeFocused();
    for (let i = 0; i < TAB_PRESSES; i += 1) {
      await page.keyboard.press('Tab');
      expect(await focusInside(dialog)).toBe(true);
    }
    await back.click();
    await expect(dialog).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

function mobileEscapeTests(): void {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('Escape closes the sheet and restores focus to the trigger', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const trigger = page.locator('.chat-header-toggle');
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: PANEL_NAME });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(errors).toEqual([]);
  });
}

function breakpointTests(): void {
  test('is a complementary side panel at 640px', async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.setViewportSize({ width: WIDE_MIN_WIDTH, height: VIEWPORT_HEIGHT });
    await signIn(page);
    await page.locator('.chat-header-toggle').click();
    await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

function tabletSheetTests(): void {
  test('is a right sheet over the content at tablet width', async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.setViewportSize({ width: TABLET_WIDTH, height: VIEWPORT_HEIGHT });
    await signIn(page);
    await page.locator('.chat-header-toggle').click();
    const panel = page.getByRole('complementary', { name: PANEL_NAME });
    await expect(panel).toBeVisible();
    const box = await panel.boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBe(TABLET_WIDTH);
    expect(box?.height).toBe(VIEWPORT_HEIGHT);
    expect(await panel.evaluate((node) => getComputedStyle(node).position)).toBe('fixed');
    expect(errors).toEqual([]);
  });
}

function narrowModalTests(): void {
  test('is a modal dialog at 639px', async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.setViewportSize({ width: NARROW_MAX_WIDTH, height: VIEWPORT_HEIGHT });
    await signIn(page);
    await page.locator('.chat-header-toggle').click();
    const dialog = page.getByRole('dialog', { name: PANEL_NAME });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
    await expect(page.getByRole('complementary', { name: PANEL_NAME })).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

/** Asserts the panel header shows the agent's logo, handle and role title. */
async function expectHeader(panel: Locator, handle: string): Promise<void> {
  const header = panel.locator('header');
  const logo = header.locator('img.agent-avatar');
  await expect(logo).toBeVisible();
  await expect(logo).toHaveAttribute('src', LOGO_SRC);
  await expect(header.locator('.agent-avatar-initials')).toHaveCount(0);
  await expect(header.locator('.agent-panel-handle')).toHaveText(`@${handle}`);
  await expect(header.locator('.agent-panel-title')).toHaveText('Agent');
}

function headerTests(): void {
  test('header shows the agent logo, handle and title', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openPanel(page);
    const panel = page.getByRole('complementary', { name: PANEL_NAME });
    await expectHeader(panel, AGENT_HANDLE);
    const logo = panel.locator('img.agent-avatar');
    expect(await logo.evaluate((img: HTMLImageElement) => img.complete)).toBe(true);
    expect(errors).toEqual([]);
  });
}

/** Resets the stateful mock API before and after each test in the enclosing describe. */
function resetMockAroundTests(): void {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
}

function switchingTests(): void {
  resetMockAroundTests();

  test('switching agents updates the open panel with no stale content', async ({
    page,
    request,
  }) => {
    const errors = collectPageErrors(page);
    const seeded = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
    expect(seeded.ok()).toBe(true);
    await signIn(page);
    await openPanel(page);
    await page
      .getByRole('navigation', { name: 'Agents' })
      .getByRole('button', { name: `@${SECOND_HANDLE}` })
      .click();
    const panel = page.getByRole('complementary', { name: `@${SECOND_HANDLE} details` });
    await expect(panel).toBeVisible();
    await expect(page.getByRole('complementary', { name: PANEL_NAME })).toHaveCount(0);
    await expectHeader(panel, SECOND_HANDLE);
    await expect(panel).not.toContainText(`@${AGENT_HANDLE}`);
    expect(errors).toEqual([]);
  });
}

test.describe('agent panel (desktop close)', desktopCloseTests);
test.describe('agent panel (desktop open)', desktopOpenTests);
test.describe('agent panel (badge focus)', badgeFocusTests);
test.describe('agent panel (macOS shortcut)', macShortcutTests);
test.describe('agent panel (breakpoint)', breakpointTests);
test.describe('agent panel (tablet sheet)', tabletSheetTests);
test.describe('agent panel (narrow modal)', narrowModalTests);
test.describe('agent panel (header)', headerTests);
test.describe('agent panel (agent switching)', switchingTests);
test.describe('agent panel (placeholder sections)', placeholderTests);
test.describe('agent panel (layout)', layoutTests);
test.describe('agent panel (sections)', sectionTests);
test.describe('agent panel (mobile placeholders)', mobilePlaceholderTests);
test.describe('agent panel (mobile sheet)', mobileTests);
test.describe('agent panel (mobile escape)', mobileEscapeTests);
