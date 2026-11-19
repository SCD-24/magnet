import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { AGENT_A_ID } from './mock/ids';
import { ACCESS_TOKEN } from './mock/oidc';
import { collectPageErrors, expectNoViolations, signIn } from './support/a11y';
import { openSettingsPage } from './support/settings';
import { MOCK_URL } from './support/visual';

const DESCRIPTION = 'Instructions agents load when a task needs them.';
const LEARN_MORE =
  'A skill reaches all your agents unless it is limited to one; switch a skill off for one agent in that agent settings.';
const RESET_TEXT =
  'Restore the built-in skills to their defaults? Your own skills are not changed.';

const WIDE_VIEWPORT = { width: 1600, height: 900 };
/** 48rem at the default 16px root size: the width the pages used to be clamped to. */
const CLAMPED_WIDTH_PX = 768;
/** The widest the settings content column may be (src/settingsPage.css). */
const COLUMN_MAX_PX = 720;
/** Measured edges may differ by this much (sub-pixel rounding). */
const EDGE_TOLERANCE_PX = 2;

const region = (page: Page, name: RegExp) => page.getByRole('region', { name });
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name });

/**
 * Asserts the scroll container spans the window, and its content column is capped and left-aligned
 * against the view's gutter. Returns the h1's left edge so callers can compare it across pages.
 */
async function expectLeftAlignedColumn(page: Page): Promise<number> {
  const layout = await page.locator('.system-view').evaluate((view: HTMLElement) => {
    const column = view.querySelector<HTMLElement>(':scope > .system-column');
    const left = view.getBoundingClientRect().left + view.clientLeft;
    const right = left + view.clientWidth;
    const box = column?.getBoundingClientRect();
    return {
      viewWidth: view.clientWidth,
      parentWidth: view.parentElement?.clientWidth ?? 0,
      paddingLeft: Number.parseFloat(getComputedStyle(view).paddingLeft),
      columnWidth: box?.width ?? 0,
      leftGap: (box?.left ?? 0) - left,
      rightGap: right - (box?.right ?? 0),
      headingLeft: view.querySelector('h1')?.getBoundingClientRect().left ?? Number.NaN,
    };
  });
  expect(layout.viewWidth).toBeGreaterThan(CLAMPED_WIDTH_PX);
  expect(Math.abs(layout.viewWidth - layout.parentWidth)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  expect(layout.columnWidth).toBeLessThanOrEqual(COLUMN_MAX_PX);
  expect(Math.abs(layout.leftGap - layout.paddingLeft)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  expect(layout.rightGap).toBeGreaterThan(layout.leftGap);
  return layout.headingLeft;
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
  await openSettingsPage(page, 'Skills', 'skills');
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
    await expect(page.getByText(DESCRIPTION)).toBeVisible();
    await page.getByText('Learn more', { exact: true }).click();
    await expect(page.getByText(LEARN_MORE)).toBeVisible();
    await expect(region(page, /^web-research/)).toContainText('Built-in');
    await expectNoViolations(page, '.settings-shell-page');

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

    await page.getByRole('button', { name: 'More skill actions' }).click();
    await page.getByRole('menuitem', { name: 'Reset defaults' }).click();
    const confirm = dialog(page, 'Reset defaults');
    await expect(confirm).toContainText(RESET_TEXT);
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await confirm.getByRole('button', { name: 'Reset defaults' }).click();
    await expect(region(page, /^web-research/)).toBeVisible();
    await expect(region(page, /^deep-research/)).toHaveCount(0);
    await expect(region(page, /^Release notes/)).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('spans the window with a left-aligned column on Skills and Tools', async ({
    page,
    request,
  }) => {
    await withoutSkillsTool(request);
    await page.setViewportSize(WIDE_VIEWPORT);
    await openSkillsPage(page);
    const firstHeadingLeft = await expectLeftAlignedColumn(page);
    await page.getByRole('link', { name: 'Open Tools' }).click();
    await expect(page.getByRole('heading', { name: 'Tools', level: 1 })).toBeFocused();
    const secondHeadingLeft = await expectLeftAlignedColumn(page);
    expect(Math.abs(secondHeadingLeft - firstHeadingLeft)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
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
