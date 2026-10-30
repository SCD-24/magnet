import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { mockUrl } from './mock/http';
import { collectPageErrors, expectNoViolations, signIn } from './support/a11y';

const MOCK_URL = mockUrl();
const ACCESS_TOKEN = 'e2e-access-token';
const SECOND_ID = 'agent-2';
const SECOND_ROW = '@second-bot';
const FIRST_ROW = '@triage-bot';
const ARCHIVE = 'Archive agent';
const UNARCHIVE = 'Unarchive agent';
const DELETE = 'Delete permanently…';
const DEFAULT_REASON =
  'This is your default agent. Make another agent the default to archive or delete it.';
const DIALOG = 'Delete agent permanently';

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  const seed = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
  expect(seed.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

const rail = (page: Page) => page.getByRole('navigation', { name: 'Agents' });
const row = (page: Page, name: string) => rail(page).getByRole('button', { name });
const archivedList = (page: Page) => rail(page).getByRole('list', { name: 'Archived agents' });

async function choose(page: Page, rowName: string, item: string): Promise<void> {
  await row(page, rowName).click({ button: 'right' });
  await page.getByRole('menuitem', { name: item }).click();
}

async function archiveSecond(page: Page): Promise<void> {
  await choose(page, SECOND_ROW, ARCHIVE);
  await expect(archivedList(page).getByText(SECOND_ROW)).toBeVisible();
}

async function typeHandleAndConfirm(page: Page): Promise<void> {
  const dialog = page.getByRole('dialog', { name: DIALOG });
  await dialog.getByLabel(/Type .* to confirm/).fill(SECOND_ROW);
  await dialog.getByRole('button', { name: 'Delete agent' }).click();
}

async function archivedVersion(request: APIRequestContext): Promise<number> {
  const response = await request.get(`${MOCK_URL}/v1/agents?include_archived=true`, {
    headers: { authorization: `Bearer ${ACCESS_TOKEN}` },
  });
  const body = (await response.json()) as { agents: { id: string; version?: number }[] };
  return body.agents.find((agent) => agent.id === SECOND_ID)?.version ?? 0;
}

test('archives an agent, deletes it permanently and it stays gone after a reload', async ({
  page,
}) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await archiveSecond(page);
  await expect(row(page, SECOND_ROW)).toHaveCount(1);
  await choose(page, SECOND_ROW, DELETE);
  await typeHandleAndConfirm(page);
  await expect(page.getByRole('dialog', { name: DIALOG })).toHaveCount(0);
  await expect(row(page, SECOND_ROW)).toHaveCount(0);
  await expect(archivedList(page)).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.chat-header-name')).toBeVisible();
  await expect(row(page, SECOND_ROW)).toHaveCount(0);
  await expect(row(page, FIRST_ROW)).toBeVisible();
  expect(errors).toEqual([]);
});

test('an archived agent can be unarchived again', async ({ page }) => {
  await signIn(page);
  await archiveSecond(page);
  await choose(page, SECOND_ROW, UNARCHIVE);
  await expect(archivedList(page)).toHaveCount(0);
  await expect(row(page, SECOND_ROW)).toBeVisible();
});

test('the first agent shows disabled actions with the reason, and axe is clean', async ({
  page,
}) => {
  await signIn(page);
  await row(page, FIRST_ROW).click({ button: 'right' });
  const archive = page.getByRole('menuitem', { name: ARCHIVE });
  const remove = page.getByRole('menuitem', { name: DELETE });
  await expect(archive).toHaveAttribute('aria-disabled', 'true');
  await expect(remove).toHaveAttribute('aria-disabled', 'true');
  await expect(archive).toHaveAccessibleDescription(DEFAULT_REASON);
  await expect(remove).toHaveAccessibleDescription(DEFAULT_REASON);
  await expectNoViolations(page, '[role="menu"]');
  await archive.click({ force: true });
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(archivedList(page)).toHaveCount(0);
});

test('Delete stays off for an agent that is still active', async ({ page }) => {
  await signIn(page);
  await row(page, SECOND_ROW).click({ button: 'right' });
  const remove = page.getByRole('menuitem', { name: DELETE });
  await expect(remove).toHaveAttribute('aria-disabled', 'true');
  await expect(remove).toHaveAccessibleDescription('Archive this agent first.');
  await remove.click({ force: true });
  await expect(page.getByRole('dialog', { name: DIALOG })).toHaveCount(0);
});

test('a delete refused because the agent was unarchived elsewhere shows inside the dialog', async ({
  page,
  request,
}) => {
  await signIn(page);
  await archiveSecond(page);
  await choose(page, SECOND_ROW, DELETE);
  const version = await archivedVersion(request);
  const restored = await request.post(
    `${MOCK_URL}/v1/agents/${SECOND_ID}:unarchive?expected_version=${String(version)}`,
    { headers: { authorization: `Bearer ${ACCESS_TOKEN}` }, data: {} },
  );
  expect(restored.ok()).toBe(true);
  await typeHandleAndConfirm(page);
  const dialog = page.getByRole('dialog', { name: DIALOG });
  await expect(dialog.getByRole('alert')).toContainText('no longer archived');
  await expect(dialog).toBeVisible();
  await expect(row(page, SECOND_ROW)).toBeVisible();
});

test('the Danger zone in the agent panel archives, unarchives and deletes like the menu', async ({
  page,
}) => {
  await signIn(page);
  await row(page, SECOND_ROW).click();
  await page.getByRole('button', { name: 'Agent details' }).click();
  const zone = page.getByRole('region', { name: 'Danger zone' });
  await expect(zone.getByRole('button', { name: DELETE })).toHaveAttribute('aria-disabled', 'true');
  await zone.getByRole('button', { name: ARCHIVE }).click();
  await expect(archivedList(page).getByText(SECOND_ROW)).toBeVisible();
  await zone.getByRole('button', { name: UNARCHIVE }).click();
  await expect(archivedList(page)).toHaveCount(0);
  await zone.getByRole('button', { name: ARCHIVE }).click();
  await expect(archivedList(page).getByText(SECOND_ROW)).toBeVisible();
  await zone.getByRole('button', { name: DELETE }).click();
  await typeHandleAndConfirm(page);
  await expect(row(page, SECOND_ROW)).toHaveCount(0);
  await expect(page.locator('.chat-header-name')).toContainText('triage-bot');
});

test('deleting a room member removes it from the room member list', async ({ page }) => {
  await signIn(page);
  await archiveSecond(page);
  await choose(page, SECOND_ROW, DELETE);
  await typeHandleAndConfirm(page);
  await expect(row(page, SECOND_ROW)).toHaveCount(0);
  await page
    .getByRole('list', { name: 'Rooms' })
    .getByRole('button', { name: /Launch plan/ })
    .click();
  await expect(page.getByRole('region', { name: 'Room Launch plan' })).toBeVisible();
  await page.getByRole('button', { name: /^Members, 1/ }).click();
  const members = page.getByRole('dialog', { name: 'Room members' });
  await expect(members.getByRole('list', { name: 'Members' }).getByRole('listitem')).toHaveCount(1);
  await expect(members.locator('.room-member-row')).toHaveCount(1);
  await expect(members.locator('.room-member-row')).toContainText('@triage-bot');
});
