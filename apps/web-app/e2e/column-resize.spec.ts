import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';
import { AGENT_HANDLE, MENU_TRIGGER, MOCK_URL } from './support/visual';

const DESKTOP = { width: 1280, height: 800 };
const RAIL_DEFAULT = 248;
const RAIL_MIN = 180;
const PANEL_MIN = 280;
const DRAG_DISTANCE = 60;
const DRAG_STEPS = 6;
const TAB_COUNT = 4;

const rail = (page: Page): Locator => page.getByRole('navigation', { name: 'Agents' });
const railHandle = (page: Page): Locator =>
  page.getByRole('separator', { name: 'Resize agents and rooms sidebar' });
const panelHandle = (page: Page): Locator =>
  page.getByRole('separator', { name: 'Resize agent details panel' });

async function edges(
  locator: Locator,
): Promise<{ left: number; right: number; top: number; bottom: number }> {
  return locator.evaluate((node) => {
    const { left, right, top, bottom } = node.getBoundingClientRect();
    return { left, right, top, bottom };
  });
}

async function expectWidth(locator: Locator, width: number): Promise<void> {
  await expect
    .poll(async () => {
      const box = await edges(locator);
      return box.right - box.left;
    })
    .toBe(width);
}

test.beforeEach(async ({ page, request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  await page.setViewportSize(DESKTOP);
});

test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test('a dragged rail width survives a reload', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await expectWidth(rail(page), RAIL_DEFAULT);
  const handle = await edges(railHandle(page));
  const x = (handle.left + handle.right) / 2;
  const y = (handle.top + handle.bottom) / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + DRAG_DISTANCE, y, { steps: DRAG_STEPS });
  await page.mouse.up();
  await expectWidth(rail(page), RAIL_DEFAULT + DRAG_DISTANCE);

  await page.reload();

  await expect(railHandle(page)).toBeVisible();
  await expectWidth(rail(page), RAIL_DEFAULT + DRAG_DISTANCE);
  expect(errors).toEqual([]);
});

test('the account menu stays inside the rail at its minimum width', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await railHandle(page).focus();
  await page.keyboard.press('Home');
  await expectWidth(rail(page), RAIL_MIN);

  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();

  expect((await edges(menu)).right).toBeLessThanOrEqual((await edges(rail(page))).right);
  expect(errors).toEqual([]);
});

test('every panel tab stays inside the panel at its minimum width', async ({ page, request }) => {
  const seeded = await request.post(`${MOCK_URL}/__mock/plans`, { data: { plans: 'seeded' } });
  expect(seeded.ok()).toBe(true);
  const errors = collectPageErrors(page);
  await signIn(page);
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: `@${AGENT_HANDLE} details` });
  const tabs = panel.getByRole('tablist', { name: 'Agent sections' }).getByRole('tab');
  await expect(tabs).toHaveCount(TAB_COUNT);
  await panelHandle(page).focus();
  await page.keyboard.press('Home');
  await expectWidth(panel, PANEL_MIN);

  const bounds = await edges(panel);
  for (const tab of await tabs.all()) {
    const box = await edges(tab);
    expect(box.left).toBeGreaterThanOrEqual(bounds.left);
    expect(box.right).toBeLessThanOrEqual(bounds.right);
    expect(box.top).toBeGreaterThanOrEqual(bounds.top);
    expect(box.bottom).toBeLessThanOrEqual(bounds.bottom);
  }
  expect(errors).toEqual([]);
});

test('an agent menu open across the divider stays above the handle', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await expectWidth(rail(page), RAIL_DEFAULT);
  await rail(page)
    .getByRole('button', { name: `@${AGENT_HANDLE}` })
    .click({ button: 'right' });
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();

  const handle = await edges(railHandle(page));
  const box = await edges(menu);
  const point = { x: (handle.left + handle.right) / 2, y: (box.top + box.bottom) / 2 };
  expect(box.left).toBeLessThan(handle.left);
  expect(box.right).toBeGreaterThan(handle.right);

  const menuIsOnTop = await menu.evaluate(
    (node, { x, y }) => node.contains(document.elementFromPoint(x, y)),
    point,
  );
  expect(menuIsOnTop).toBe(true);
  expect(errors).toEqual([]);
});

test('the rail handle leaves the rail scrollbar free', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await expectWidth(rail(page), RAIL_DEFAULT);

  const overlap = (await edges(rail(page))).right - (await edges(railHandle(page))).left;

  expect(overlap).toBeLessThanOrEqual(1);
  expect(errors).toEqual([]);
});
