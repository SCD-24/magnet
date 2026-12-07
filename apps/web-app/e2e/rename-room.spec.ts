import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, signInWithStream } from './support/a11y';
import { MOCK_URL } from './support/visual';

const OLD_TITLE = 'Launch plan';
const NEW_TITLE = 'Launch plan v2';
const DIALOG = 'Rename room';
const EMPTY_ERROR = 'Enter a room title.';
const LONG_ERROR = 'Use 80 characters or fewer.';
const LONG_TITLE = 'x'.repeat(81);

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  const seed = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
  expect(seed.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

const roomRow = (page: Page, title: string) =>
  page.getByRole('list', { name: 'Rooms' }).getByRole('button', { name: new RegExp(title) });

async function openRenameDialog(page: Page) {
  await roomRow(page, OLD_TITLE).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename room…' }).click();
  const dialog = page.getByRole('dialog', { name: DIALOG });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('renames a room from the rail menu and shows it in the rail and the header', async ({
  page,
}) => {
  const errors = collectPageErrors(page);
  await signInWithStream(page);
  await roomRow(page, OLD_TITLE).click();
  await expect(page.getByRole('heading', { name: OLD_TITLE, exact: true })).toBeVisible();
  const dialog = await openRenameDialog(page);
  await dialog.getByLabel('Room name').fill(NEW_TITLE);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('dialog', { name: DIALOG })).toHaveCount(0);
  await expect(roomRow(page, NEW_TITLE)).toBeVisible();
  await expect(page.getByRole('heading', { name: NEW_TITLE, exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: OLD_TITLE, exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('shows an inline error for an empty or too long title and keeps the dialog open', async ({
  page,
}) => {
  const errors = collectPageErrors(page);
  await signInWithStream(page);
  const dialog = await openRenameDialog(page);
  const input = dialog.getByLabel('Room name');
  await input.fill('');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toHaveText(EMPTY_ERROR);
  await input.fill(LONG_TITLE);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toHaveText(LONG_ERROR);
  await expect(roomRow(page, OLD_TITLE)).toBeVisible();
  expect(errors).toEqual([]);
});
