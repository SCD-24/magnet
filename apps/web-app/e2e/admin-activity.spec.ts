import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';

const CORS = { 'access-control-allow-origin': '*' };

const party = (username: string) => ({ username, deleted: false });
const decision = (id: string, at: string, over: Record<string, unknown> = {}) => ({
  id,
  decidedAt: at,
  decision: 'approved',
  admin: party('alex'),
  person: party('sam'),
  ...over,
});

const NEWEST = [
  decision('d1', '2025-05-14T15:42:00.000Z'),
  decision('d2', '2025-05-13T09:05:00.000Z', {
    decision: 'rejected',
    person: { username: 'gone', deleted: true },
  }),
];
const OLDER = [decision('d3', '2025-05-12T08:00:00.000Z', { person: party('kim') })];

/** Answers the decisions list: the newest page, then the older one for the cursor. */
async function stubDecisions(page: Page): Promise<void> {
  await page.route('**/v1/admin/decisions*', (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    const body = cursor
      ? { decisions: OLDER, nextCursor: null }
      : { decisions: NEWEST, nextCursor: 'c1' };
    return route.fulfill({ json: body, headers: CORS });
  });
}

test.describe('admin activity log', () => {
  test('lists decisions below People and loads older ones', async ({ page }) => {
    const errors = collectPageErrors(page);
    await stubDecisions(page);
    await signIn(page);
    await page.goto('/settings/people');

    const section = page.getByTestId('activity');
    await expect(section.getByRole('heading', { name: 'Activity' })).toBeVisible();
    const table = section.getByRole('table', { name: 'Admin decisions' });
    await expect(table.getByRole('row')).toHaveCount(3);
    await expect(table).toContainText('14 May 2025');
    await expect(table).toContainText('Deleted user');

    await section.getByRole('button', { name: 'Show older' }).click();
    await expect(table.getByRole('row')).toHaveCount(4);
    await expect(table).toContainText('kim');
    await expect(section.getByRole('button', { name: 'Show older' })).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('shows the empty state', async ({ page }) => {
    await page.route('**/v1/admin/decisions*', (route) =>
      route.fulfill({ json: { decisions: [], nextCursor: null }, headers: CORS }),
    );
    await signIn(page);
    await page.goto('/settings/people');
    await expect(page.getByTestId('activity').getByText('No decisions yet.')).toBeVisible();
  });

  test('shows an error with Retry when the list fails', async ({ page }) => {
    await page.route('**/v1/admin/decisions*', (route) =>
      route.fulfill({ status: 500, json: { code: 'internal' }, headers: CORS }),
    );
    await signIn(page);
    await page.goto('/settings/people');
    const section = page.getByTestId('activity');
    await expect(section.getByRole('alert')).toBeVisible();
    await expect(section.getByRole('button', { name: 'Retry' })).toBeVisible();
  });
});
