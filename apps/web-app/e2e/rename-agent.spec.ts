import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';
import { MOCK_URL } from './support/visual';

const OLD_ROW = '@triage-bot';
const NEW_HANDLE = 'atlas';
const NEW_ROW = `@${NEW_HANDLE}`;
const TAKEN_HANDLE = 'second-bot';
const DIALOG = 'Rename agent';

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  const seed = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
  expect(seed.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

const agentRow = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Agents' }).getByRole('button', { name });

async function openRenameDialog(page: Page) {
  await agentRow(page, OLD_ROW).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  const dialog = page.getByRole('dialog', { name: DIALOG });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('renames an agent from the rail menu and shows the handle in the rail and the header', async ({
  page,
}) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await expect(page.getByRole('heading', { name: OLD_ROW, exact: true })).toBeVisible();
  const dialog = await openRenameDialog(page);
  await dialog.getByLabel('Handle').fill(NEW_HANDLE);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('dialog', { name: DIALOG })).toHaveCount(0);
  await expect(agentRow(page, NEW_ROW)).toBeVisible();
  await expect(agentRow(page, OLD_ROW)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: NEW_ROW, exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('says a taken handle is taken and keeps the dialog open', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  const dialog = await openRenameDialog(page);
  await dialog.getByLabel('Handle').fill(TAKEN_HANDLE);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toHaveText(
    `@${TAKEN_HANDLE} is taken. Choose another handle.`,
  );
  await expect(agentRow(page, OLD_ROW)).toBeVisible();
  expect(errors).toEqual([]);
});
