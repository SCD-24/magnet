import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';
import { MENU_TRIGGER, MOCK_URL } from './support/visual';

/** The second agent: not the first shown one (@triage-bot), so the default would not match it. */
const SECOND_ROW = '@second-bot';
const SECOND_NAME = 'second-bot';
const ROOM_TITLE = 'Launch plan';
const ROOM_REGION = `Room ${ROOM_TITLE}`;
const LOGIN_HEADING = 'Mock identity provider login';

const rail = (page: Page) => page.getByRole('navigation', { name: 'Agents' });
const header = (page: Page) => page.locator('.chat-header-name');
const roomRow = (page: Page) =>
  page.getByRole('list', { name: 'Rooms' }).getByRole('button', { name: new RegExp(ROOM_TITLE) });
const roomRegion = (page: Page) => page.getByRole('region', { name: ROOM_REGION });

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  const seed = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
  expect(seed.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test('reload reopens the agent chat that was open', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await rail(page).getByRole('button', { name: SECOND_ROW }).click();
  await expect(header(page)).toContainText(SECOND_NAME);
  await page.reload();
  await expect(header(page)).toBeVisible();
  await expect(header(page)).toContainText(SECOND_NAME);
  expect(errors).toEqual([]);
});

test('reload reopens the room that was open', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await roomRow(page).click();
  await expect(roomRegion(page)).toBeVisible();
  await expect(roomRow(page)).toHaveAttribute('aria-current', 'true');
  await page.reload();
  await expect(roomRegion(page)).toBeVisible();
  await expect(roomRow(page)).toHaveAttribute('aria-current', 'true');
  expect(errors).toEqual([]);
});

test('signing out and back in reopens the agent chat that was open', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await rail(page).getByRole('button', { name: SECOND_ROW }).click();
  await expect(header(page)).toContainText(SECOND_NAME);
  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: LOGIN_HEADING })).toBeVisible();
  await page.getByRole('link', { name: 'Log in' }).click();
  await expect(header(page)).toBeVisible();
  await expect(header(page)).toContainText(SECOND_NAME);
  expect(errors).toEqual([]);
});
