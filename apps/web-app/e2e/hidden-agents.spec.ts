import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, expectNoViolations, signIn } from './support/a11y';

const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const TAP_TARGET = 44;
const SECOND_ROW = '@second-bot';
const SECOND_HANDLE = 'second-bot';
const FIRST_HANDLE = 'triage-bot';
const HIDE = 'Hide from sidebar';
const ARCHIVE = 'Archive agent';
const DELETE = 'Delete permanently…';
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
const hiddenToggle = (page: Page) => rail(page).getByRole('button', { name: /^Hidden \(/ });
const hiddenList = (page: Page) => rail(page).getByRole('list', { name: 'Hidden agents' });
const archivedList = (page: Page) => rail(page).getByRole('list', { name: 'Archived agents' });
const modal = (page: Page) => page.getByRole('dialog', { name: 'New agent' });

async function choose(page: Page, rowName: string, item: string): Promise<void> {
  await row(page, rowName).click({ button: 'right' });
  await page.getByRole('menuitem', { name: item }).click();
}

async function hideSecond(page: Page): Promise<void> {
  await choose(page, SECOND_ROW, HIDE);
  await expect(hiddenToggle(page)).toHaveText('Hidden (1)');
  await expect(hiddenToggle(page)).toHaveAttribute('aria-expanded', 'false');
}

async function typeInNewAgent(page: Page, handle: string): Promise<void> {
  await page.getByRole('button', { name: 'New agent' }).click();
  await modal(page).getByRole('radio', { name: /Dev/ }).click();
  await modal(page).getByLabel('Handle').fill(handle);
}

test('hides an agent, finds it under Hidden and shows it in the sidebar again', async ({
  page,
}) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await hideSecond(page);
  await expect(row(page, SECOND_ROW)).toHaveCount(0);
  await hiddenToggle(page).click();
  await expect(hiddenToggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(hiddenList(page).locator('.rail-item-name')).toHaveText(SECOND_ROW);
  await hiddenList(page)
    .getByRole('button', { name: /^Show in sidebar/ })
    .click();
  await expect(hiddenToggle(page)).toHaveCount(0);
  await expect(row(page, SECOND_ROW)).toBeVisible();
  expect(errors).toEqual([]);
});

test('a hidden agent can be archived from the Hidden group', async ({ page }) => {
  await signIn(page);
  await hideSecond(page);
  await hiddenToggle(page).click();
  await hiddenList(page)
    .getByRole('button', { name: /^Archive/ })
    .click();
  await expect(hiddenToggle(page)).toHaveCount(0);
  await expect(archivedList(page).getByText(SECOND_ROW)).toBeVisible();
});

test('hide, archive, restore: the agent returns to the main list with focus on its row', async ({
  page,
}) => {
  await signIn(page);
  await hideSecond(page);
  await hiddenToggle(page).click();
  await hiddenList(page)
    .getByRole('button', { name: /^Archive/ })
    .click();
  await expect(archivedList(page).getByText(SECOND_ROW)).toBeVisible();
  await choose(page, SECOND_ROW, 'Unarchive agent');
  await expect(archivedList(page)).toHaveCount(0);
  await expect(hiddenToggle(page)).toHaveCount(0);
  const restored = rail(page).locator('.rail-list').getByRole('button', { name: SECOND_ROW });
  await expect(restored).toBeVisible();
  await expect(restored).toBeFocused();
});

test('hide, archive, delete, then the same name can be created again', async ({
  page,
  request,
}) => {
  await signIn(page);
  await hideSecond(page);
  await hiddenToggle(page).click();
  await hiddenList(page)
    .getByRole('button', { name: /^Archive/ })
    .click();
  await expect(archivedList(page).getByText(SECOND_ROW)).toBeVisible();
  await choose(page, SECOND_ROW, DELETE);
  const dialog = page.getByRole('dialog', { name: DIALOG });
  await dialog.getByLabel(/Type .* to confirm/).fill(SECOND_ROW);
  await dialog.getByRole('button', { name: 'Delete agent' }).click();
  await expect(dialog).toHaveCount(0);
  await typeInNewAgent(page, SECOND_HANDLE);
  await expect(modal(page).getByRole('button', { name: 'Create' })).toBeEnabled();
  await modal(page).getByRole('button', { name: 'Create' }).click();
  await expect(modal(page)).toHaveCount(0);
  await expect(row(page, SECOND_ROW)).toBeVisible();
  const created = await (await request.get(`${MOCK_URL}/__mock/created`)).json();
  expect(created.bodies).toHaveLength(1);
});

test.describe('name already taken', () => {
  test('your own active agent offers Open it', async ({ page }) => {
    await signIn(page);
    await typeInNewAgent(page, FIRST_HANDLE);
    await expect(modal(page).getByRole('alert').first()).toContainText(
      'already one of your agents',
    );
    await expect(modal(page).getByRole('button', { name: 'Create' })).toBeDisabled();
    await modal(page).getByRole('button', { name: 'Open it' }).click();
    await expect(modal(page)).toHaveCount(0);
    await expect(page.locator('.chat-header-name')).toContainText(FIRST_HANDLE);
  });

  test('your own hidden agent offers Show it', async ({ page }) => {
    await signIn(page);
    await hideSecond(page);
    await typeInNewAgent(page, SECOND_HANDLE);
    await expect(modal(page).getByRole('alert').first()).toContainText('hidden from the sidebar');
    await modal(page).getByRole('button', { name: 'Show it' }).click();
    await expect(modal(page)).toHaveCount(0);
    await expect(hiddenToggle(page)).toHaveCount(0);
    await expect(row(page, SECOND_ROW)).toBeVisible();
  });

  test('your own archived agent offers Restore and Delete', async ({ page }) => {
    await signIn(page);
    await choose(page, SECOND_ROW, ARCHIVE);
    await expect(archivedList(page).getByText(SECOND_ROW)).toBeVisible();
    await typeInNewAgent(page, SECOND_HANDLE);
    await expect(modal(page).getByRole('alert').first()).toContainText('archived agents');
    await expect(modal(page).getByRole('button', { name: 'Delete' })).toBeVisible();
    await modal(page).getByRole('button', { name: 'Restore' }).click();
    await expect(modal(page)).toHaveCount(0);
    await expect(archivedList(page)).toHaveCount(0);
    await expect(row(page, SECOND_ROW)).toBeVisible();
  });

  test("someone else's handle gets the plain message and no actions", async ({ page }) => {
    await signIn(page);
    await page.route('**/v1/agents', (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      return route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'handle_taken' }),
      });
    });
    await page.getByRole('button', { name: 'New agent' }).click();
    await modal(page).getByRole('radio', { name: /Dev/ }).click();
    await modal(page).getByLabel('Handle').fill('someone-else');
    await modal(page).getByRole('button', { name: 'Create' }).click();
    await expect(modal(page).getByRole('alert').first()).toContainText('already taken');
    await expect(
      modal(page).getByRole('button', { name: /Restore|Show it|Open it|Delete/ }),
    ).toHaveCount(0);
  });
});

for (const scheme of ['light', 'dark'] as const) {
  test(`axe is clean on the expanded Hidden list (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page);
    await hideSecond(page);
    await hiddenToggle(page).click();
    await expect(hiddenList(page)).toBeVisible();
    await expectNoViolations(page, '.rail-hidden');
  });
}

for (const width of [800, 1024]) {
  test(`the expanded Hidden group fits the rail at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await signIn(page);
    await hideSecond(page);
    await hiddenToggle(page).click();
    await expect(hiddenList(page)).toBeVisible();
    const fits = await rail(page).evaluate((nav) => {
      const bounds = nav.getBoundingClientRect();
      // Visually-hidden labels are clipped to 1px; what they contain is not on screen.
      const els = Array.from(nav.querySelectorAll('.rail-hidden, .rail-hidden *')).filter(
        (el) => !el.closest('.rail-item-text, .rail-hidden-text'),
      );
      const inside = els.every((el) => {
        const box = el.getBoundingClientRect();
        return box.width === 0 || (box.left >= bounds.left - 1 && box.right <= bounds.right + 1);
      });
      return inside && nav.scrollWidth <= nav.clientWidth;
    });
    expect(fits).toBe(true);
    const toggleBox = await hiddenToggle(page).boundingBox();
    expect(toggleBox?.height).toBeLessThan(TAP_TARGET * 2);
    const actions = hiddenList(page).getByRole('button', { name: /^(Show in sidebar|Archive)$/ });
    if (width === 800) {
      await expect(actions.first()).toBeHidden();
      await row(page, SECOND_ROW).click({ button: 'right' });
      await expect(page.getByRole('menuitem', { name: 'Show in sidebar' })).toBeVisible();
      await expect(page.getByRole('menuitem', { name: ARCHIVE })).toBeVisible();
    }
  });
}

test.describe('on a narrow screen', () => {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('the Hidden list has 44px targets and is axe-clean at 390px', async ({ page }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'Open agent list' }).click();
    await expect(page.getByRole('dialog', { name: 'Agents' })).toBeVisible();
    await hideSecond(page);
    await hiddenToggle(page).click();
    await expect(hiddenList(page)).toBeVisible();
    for (const button of await hiddenList(page).getByRole('button').all()) {
      const box = await button.boundingBox();
      expect(box?.height).toBeGreaterThanOrEqual(TAP_TARGET);
    }
    await expectNoViolations(page, '.rail-hidden');
  });
});
