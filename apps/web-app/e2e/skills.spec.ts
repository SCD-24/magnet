import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { AGENT_A_ID } from './mock/ids';
import { mockUrl } from './mock/http';
import { ACCESS_TOKEN } from './mock/oidc';
import { collectPageErrors, expectNoViolations, signIn } from './support/a11y';

const MOCK_URL = mockUrl();
const MENU_TRIGGER = 'Account menu for e2e-user';
const INTRO =
  'Instructions your agents can load when a task needs them. A skill reaches all your agents unless it is limited to one; switch a skill off for one agent in that agent settings.';
const RESET_TEXT =
  'Restore the built-in skills to their defaults? Your own skills are not changed.';

const WIDE_VIEWPORT = { width: 1600, height: 900 };
/** 48rem at the default 16px root size: the width the pages used to be clamped to. */
const CLAMPED_WIDTH_PX = 768;
/** 64rem at the default 16px root size: the widest the content column may be. */
const COLUMN_MAX_PX = 1024;
/** The column's left and right gaps may differ by this much (sub-pixel rounding). */
const CENTRE_TOLERANCE_PX = 2;

const region = (page: Page, name: RegExp) => page.getByRole('region', { name });
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name });

/** Asserts the scroll container spans the window, and its content column is capped and centred in it. */
async function expectCenteredColumn(page: Page): Promise<void> {
  const layout = await page.locator('.system-view').evaluate((view: HTMLElement) => {
    const column = view.querySelector<HTMLElement>(':scope > .system-column');
    const left = view.getBoundingClientRect().left + view.clientLeft;
    const right = left + view.clientWidth;
    const box = column?.getBoundingClientRect();
    return {
      viewWidth: view.clientWidth,
      parentWidth: view.parentElement?.clientWidth ?? 0,
      columnWidth: box?.width ?? 0,
      leftGap: (box?.left ?? 0) - left,
      rightGap: right - (box?.right ?? 0),
    };
  });
  expect(layout.viewWidth).toBeGreaterThan(CLAMPED_WIDTH_PX);
  expect(Math.abs(layout.viewWidth - layout.parentWidth)).toBeLessThanOrEqual(CENTRE_TOLERANCE_PX);
  expect(layout.columnWidth).toBeLessThanOrEqual(COLUMN_MAX_PX);
  expect(Math.abs(layout.leftGap - layout.rightGap)).toBeLessThanOrEqual(CENTRE_TOLERANCE_PX);
}

/** The mock grants agent A the Skills tool by default; takes it away so the page shows the no-tool note. */
async function withoutSkillsTool(request: APIRequestContext): Promise<void> {
  const res = await request.put(`${MOCK_URL}/v1/agents/${AGENT_A_ID}/tools`, {
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
    data: { tools: [] },
  });
  expect(res.ok()).toBe(true);
}

async function openSkillsPage(page: Page): Promise<void> {
  await signIn(page);
  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  await expect(page.getByRole('menuitem')).toHaveText([
    'System',
    'Agents',
    'Skills',
    'Lessons',
    'Tools',
    'Connections',
    'Review',
    'Settings',
    'Sign out',
  ]);
  await page.getByRole('menuitem', { name: 'Skills' }).click();
  await expect(page).toHaveURL(/\/skills$/);
  await expect(page.getByRole('heading', { name: 'Skills', level: 1 })).toBeFocused();
  await expect(region(page, /^web-research/)).toBeVisible();
}

test.describe('skills page', () => {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });

  test('adds, edits and resets skills', async ({ page }) => {
    const errors = collectPageErrors(page);
    await openSkillsPage(page);
    await expect(page.getByText(INTRO)).toBeVisible();
    await expect(region(page, /^web-research/)).toContainText('Built-in');
    await expectNoViolations(page, '.system-view');

    await page.getByRole('button', { name: 'Add skill' }).click();
    const add = dialog(page, 'Add skill');
    await expect(add.getByLabel('Name')).toBeFocused();
    await add.getByLabel('Name').fill('Release notes');
    await add.getByLabel('Description').fill('Write the release notes.');
    await add.getByLabel('Instructions').fill('List every change.');
    await add.getByRole('button', { name: 'Save' }).click();
    await expect(region(page, /^Release notes/)).toBeVisible();
    await expect(
      page.getByRole('status').filter({ hasText: 'Release notes was saved.' }),
    ).toBeVisible();

    await region(page, /^web-research/)
      .getByRole('button', { name: 'Edit' })
      .click();
    const edit = dialog(page, 'Edit web-research');
    await edit.getByLabel('Name').fill('deep-research');
    await edit.getByRole('button', { name: 'Save' }).click();
    await expect(region(page, /^deep-research/)).toContainText('Customized');

    await page.getByRole('button', { name: 'Reset defaults' }).click();
    const confirm = dialog(page, 'Reset defaults');
    await expect(confirm).toContainText(RESET_TEXT);
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await confirm.getByRole('button', { name: 'Reset defaults' }).click();
    await expect(region(page, /^web-research/)).toBeVisible();
    await expect(region(page, /^deep-research/)).toHaveCount(0);
    await expect(region(page, /^Release notes/)).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('spans the window with a centred column on Skills and Tools', async ({ page, request }) => {
    await withoutSkillsTool(request);
    await page.setViewportSize(WIDE_VIEWPORT);
    await openSkillsPage(page);
    await expectCenteredColumn(page);
    await page.getByRole('link', { name: 'Open Tools' }).click();
    await expect(page.getByRole('heading', { name: 'Tools', level: 1 })).toBeFocused();
    await expectCenteredColumn(page);
  });

  test('links to the Tools page when no agent has the Skills tool', async ({ page, request }) => {
    await withoutSkillsTool(request);
    await openSkillsPage(page);
    await expect(page.getByText(/None of your agents has the Skills tool/)).toBeVisible();
    await page.getByRole('link', { name: 'Open Tools' }).click();
    await expect(page).toHaveURL(/\/tools$/);
    await expect(page.getByRole('heading', { name: 'Tools', level: 1 })).toBeFocused();
  });
});
