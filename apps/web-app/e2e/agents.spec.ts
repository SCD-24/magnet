import { expect, test, type Page } from '@playwright/test';
import { mockUrl } from './mock/http';
import { collectPageErrors, expectNoViolations, signIn } from './support/a11y';

const MOCK_URL = mockUrl();
const MENU_TRIGGER = 'Account menu for e2e-user';
const INTRO =
  'Starting points for new agents. Editing one does not change agents you already have.';
const RESET_TEXT =
  'Restore the built-in definitions to their defaults? Your agents and your own definitions are not changed.';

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

async function openAgentsPage(page: Page): Promise<void> {
  await signIn(page);
  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  await page.getByRole('menuitem', { name: 'Agents' }).click();
  await expect(page.getByRole('heading', { name: 'Agents', level: 1 })).toBeFocused();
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

  test('sits between System and Skills and lists agents and definitions', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await page.getByRole('button', { name: MENU_TRIGGER }).click();
    await expect(page.getByRole('menuitem')).toHaveText([
      'System',
      'Agents',
      'Skills',
      'Tools',
      'Settings',
      'Sign out',
    ]);
    await page.getByRole('menuitem', { name: 'Agents' }).click();
    await expect(page).toHaveURL(/\/agents$/);
    await expect(page.getByRole('heading', { name: 'Your agents' })).toBeVisible();
    await expect(page.getByText(INTRO)).toBeVisible();
    await expect(region(page, /^Assistant/)).toContainText('Built-in');
    await expectNoViolations(page, '.system-view');
    await page.getByRole('button', { name: 'Back to chat' }).click();
    await expect(page).toHaveURL(/\/$/);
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

  test('spans the window with a centred column on Agents and System', async ({ page }) => {
    await page.setViewportSize(WIDE_VIEWPORT);
    await openAgentsPage(page);
    await expectCenteredColumn(page);
    await page.getByRole('button', { name: 'Back to chat' }).click();
    await page.getByRole('button', { name: MENU_TRIGGER }).click();
    await page.getByRole('menuitem', { name: 'System' }).click();
    await expect(page.getByRole('heading', { name: 'System', level: 1 })).toBeFocused();
    await expectCenteredColumn(page);
  });

  test('opens an agent, and removes one by archiving it', async ({ page, request }) => {
    await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
    await openAgentsPage(page);
    const second = region(page, /^@second-bot/);
    await second.getByRole('button', { name: 'Remove' }).click();
    await expect(second).toContainText('@second-bot is archived.');
    await expect(second.getByRole('button', { name: 'Delete permanently…' })).toBeVisible();
    await second.getByRole('button', { name: 'Open' }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { name: 'Agents', level: 1 })).toHaveCount(0);
  });
});
