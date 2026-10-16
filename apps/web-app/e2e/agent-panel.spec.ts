import { expect, test, type Locator, type Page } from '@playwright/test';

/** Handle of the fixture agent served by the mock API (set-model.200.json). */
const AGENT_HANDLE = 'triage-bot';
const PANEL_NAME = `@${AGENT_HANDLE} details`;
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const TAB_PRESSES = 6;
const PLACEHOLDER_COUNT = 2;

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

/** Opens the desktop panel from the header name button; returns the trigger. */
async function openPanel(page: Page): Promise<Locator> {
  const trigger = page.locator('.chat-header-name');
  await trigger.click();
  await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
  return trigger;
}

/** Whether the element holding focus is inside the given locator. */
function focusInside(container: Locator): Promise<boolean> {
  return container.evaluate((node) => node.contains(document.activeElement));
}

function desktopCloseTests(): void {
  test('opens from the name button and closes with the X, restoring focus', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const trigger = page.locator('.chat-header-name');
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

function placeholderTests(): void {
  test('shows collapsed Routines and Computer sections that expand', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openPanel(page);
    for (const name of ['Routines', 'Computer']) {
      const toggle = page.getByRole('button', { name, exact: true });
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    }
    await expect(page.getByText('Coming soon')).toHaveCount(PLACEHOLDER_COUNT);
    expect(errors).toEqual([]);
  });
}

function mobilePlaceholderTests(): void {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('placeholder sections fit the sheet without horizontal overflow', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await page.locator('.chat-header-name').click();
    const dialog = page.getByRole('dialog', { name: PANEL_NAME });
    const toggle = page.getByRole('button', { name: 'Computer', exact: true });
    await toggle.scrollIntoViewIfNeeded();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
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
    const trigger = page.locator('.chat-header-name');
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

test.describe('agent panel (desktop close)', desktopCloseTests);
test.describe('agent panel (desktop open)', desktopOpenTests);
test.describe('agent panel (placeholder sections)', placeholderTests);
test.describe('agent panel (mobile placeholders)', mobilePlaceholderTests);
test.describe('agent panel (mobile sheet)', mobileTests);
