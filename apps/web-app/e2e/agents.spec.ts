import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, expectNoViolations, signIn } from './support/a11y';
import { openSettingsPage, backToChat, settingsNav } from './support/settings';
import { MOCK_URL } from './support/visual';

const INTRO =
  'Starting points for new agents. Editing one does not change agents you already have.';
const RESET_TEXT =
  'Restore the built-in definitions to their defaults? Your agents and your own definitions are not changed.';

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

async function openAgentsPage(page: Page): Promise<void> {
  await signIn(page);
  await openSettingsPage(page, 'Agents', 'agents');
  await expect(page.getByRole('heading', { name: 'Agents', level: 1 })).toBeFocused();
  await page.getByRole('tab', { name: 'Templates' }).click();
  await expect(region(page, /^Developer/)).toBeVisible();
}

/** Adds a definition through the editor and waits for its card. */
async function addDefinition(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: 'Add definition' }).click();
  const editor = dialog(page, 'Add definition');
  await editor.getByLabel('Title').fill(title);
  await editor.getByLabel('Instructions').fill('Write clear docs.');
  await editor.getByRole('button', { name: 'Save' }).click();
  await expect(region(page, new RegExp(`^${title}`))).toBeVisible();
}

test.describe('agents page', () => {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });

  test('opens from the Settings sidebar and lists agents and definitions', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openSettingsPage(page, 'Agents', 'agents');
    await expect(page.getByRole('heading', { name: 'Your agents' })).toBeVisible();
    await page.getByRole('tab', { name: 'Templates' }).click();
    await expect(page.getByText(INTRO)).toBeVisible();
    await expect(region(page, /^Assistant/)).toContainText('Built-in');
    await expectNoViolations(page, '.settings-shell-page');
    await backToChat(page);
    await expect(settingsNav(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('edits a built-in definition and resets defaults, keeping custom ones', async ({ page }) => {
    await openAgentsPage(page);
    await region(page, /^Developer/)
      .getByRole('button', { name: 'Edit' })
      .click();
    const editor = dialog(page, 'Edit Developer');
    await editor.getByLabel('Title').fill('Builder');
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(region(page, /^Builder/)).toContainText('Customized');
    await addDefinition(page, 'Writer');

    await page.getByRole('button', { name: 'Reset defaults' }).click();
    const confirm = dialog(page, 'Reset defaults');
    await expect(confirm).toContainText(RESET_TEXT);
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await confirm.getByRole('button', { name: 'Reset defaults' }).click();
    await expect(region(page, /^Developer/)).toBeVisible();
    await expect(region(page, /^Builder/)).toHaveCount(0);
    await expect(region(page, /^Writer/)).toBeVisible();
  });

  test('deletes a custom definition after confirmation', async ({ page }) => {
    await openAgentsPage(page);
    await addDefinition(page, 'Writer');
    await region(page, /^Writer/)
      .getByRole('button', { name: 'Delete' })
      .click();
    await dialog(page, 'Delete definition').getByRole('button', { name: 'Delete' }).click();
    await expect(region(page, /^Writer/)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Agent definitions' })).toBeFocused();
  });

  test('creates an agent from a definition with it preselected', async ({ page, request }) => {
    await openAgentsPage(page);
    await region(page, /^Designer/)
      .getByRole('button', { name: 'Create agent from this' })
      .click();
    const modal = dialog(page, 'New agent');
    await expect(modal.getByRole('radio', { name: /Designer/ })).toBeChecked();
    await expect(modal.getByLabel('Handle')).toHaveValue('design-agent');
    await modal.getByRole('button', { name: 'Create' }).click();
    await expect(page.getByLabel('Message')).toBeFocused();
    await expect(page).toHaveURL(/\/$/);
    const created = await (await request.get(`${MOCK_URL}/__mock/created`)).json();
    expect(created.bodies).toEqual([expect.objectContaining({ template: 'design' })]);
  });

  test('spans the window with a left-aligned column on Agents and Agent guidance', async ({
    page,
  }) => {
    await page.setViewportSize(WIDE_VIEWPORT);
    await openAgentsPage(page);
    const firstHeadingLeft = await expectLeftAlignedColumn(page);
    await backToChat(page);
    await openSettingsPage(page, 'Agent guidance', 'agent-guidance');
    await expect(page.getByRole('heading', { name: 'Agent guidance', level: 1 })).toBeFocused();
    const secondHeadingLeft = await expectLeftAlignedColumn(page);
    expect(Math.abs(secondHeadingLeft - firstHeadingLeft)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  });

  test('opens an agent, and removes one by archiving it', async ({ page, request }) => {
    await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
    await signIn(page);
    await openSettingsPage(page, 'Agents', 'agents');
    await page.getByRole('button', { name: 'More actions for @second-bot' }).click();
    await page.getByRole('menuitem', { name: 'Remove' }).click();
    const archived = page.locator('details.agent-archived');
    await archived.locator('summary').click();
    await expect(archived.getByText('@second-bot')).toBeVisible();
    await expect(archived.getByRole('button', { name: 'Delete permanently…' })).toBeVisible();
    await page.getByRole('button', { name: /^More actions for/ }).click();
    await page.getByRole('menuitem', { name: 'Open' }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { name: 'Agents', level: 1 })).toHaveCount(0);
  });
});
