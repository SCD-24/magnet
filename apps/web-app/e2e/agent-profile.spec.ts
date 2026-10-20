import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';

const AGENT_HANDLE = 'triage-bot';
const PANEL_NAME = `@${AGENT_HANDLE} details`;
const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
const INITIAL_TITLE = 'Triage Bot';
const NEW_TITLE = 'Inbox Lead';

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

async function fault(request: APIRequestContext, mode: string): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/fault`, {
    data: { target: 'agent-profile', mode },
  });
  expect(response.ok()).toBe(true);
}

async function openPanel(page: Page): Promise<Locator> {
  await signIn(page);
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel).toBeVisible();
  return panel;
}

function profile(panel: Locator): Locator {
  return panel.getByRole('region', { name: 'Profile' });
}

async function startEdit(panel: Locator): Promise<Locator> {
  const section = profile(panel);
  await section.getByRole('button', { name: 'Edit profile' }).click();
  return section;
}

test('the panel shows the real title, not a role label', async ({ page }) => {
  const errors = collectPageErrors(page);
  const panel = await openPanel(page);
  await expect(panel.locator('.agent-panel-title')).toHaveText(INITIAL_TITLE);
  const section = profile(panel);
  await expect(section).toContainText(INITIAL_TITLE);
  await expect(section).toContainText('Sorts the inbox');
  await expect(section).toContainText('Be brief.');
  expect(errors).toEqual([]);
});

test('saving a new title updates the panel and keeps the model save working', async ({ page }) => {
  const errors = collectPageErrors(page);
  const panel = await openPanel(page);
  const section = await startEdit(panel);
  await expect(section.getByRole('textbox', { name: /^Title/ })).toBeFocused();
  await section.getByRole('textbox', { name: /^Title/ }).fill(NEW_TITLE);
  await section.getByRole('button', { name: 'Save profile' }).click();
  await expect(section.getByText('Profile saved')).toBeVisible();
  await expect(panel.locator('.agent-panel-title')).toHaveText(NEW_TITLE);
  await expect(section.getByRole('button', { name: 'Edit profile' })).toBeFocused();
  // the saved profile bumped the version, so the model picker must not conflict
  await panel.getByRole('combobox', { name: 'Model' }).click();
  await page.getByRole('option', { name: /^Claude Sonnet 4/ }).click();
  await panel.getByRole('button', { name: 'Save model' }).click();
  await panel.getByRole('button', { name: 'Confirm and save' }).click();
  await expect(panel.getByText('Model saved.')).toBeVisible();
  expect(errors).toEqual([]);
});

test('an empty title cannot be saved', async ({ page }) => {
  const panel = await openPanel(page);
  const section = await startEdit(panel);
  await section.getByRole('textbox', { name: /^Title/ }).fill('   ');
  await expect(section.getByRole('button', { name: 'Save profile' })).toBeDisabled();
  await expect(section.getByRole('alert')).toBeVisible();
});

test('cancel discards the edits', async ({ page }) => {
  const panel = await openPanel(page);
  const section = await startEdit(panel);
  await section.getByRole('textbox', { name: /^Title/ }).fill(NEW_TITLE);
  await section.getByRole('button', { name: 'Cancel' }).click();
  await expect(section.getByRole('button', { name: 'Edit profile' })).toBeVisible();
  await expect(panel.locator('.agent-panel-title')).toHaveText(INITIAL_TITLE);
});

test('a failed save keeps the draft and Retry saves it', async ({ page, request }) => {
  const panel = await openPanel(page);
  const section = await startEdit(panel);
  await section.getByRole('textbox', { name: /^Title/ }).fill(NEW_TITLE);
  await fault(request, 'fail-once');
  await section.getByRole('button', { name: 'Save profile' }).click();
  await expect(section.getByRole('alert')).toContainText('Could not save the profile.');
  await expect(section.getByRole('textbox', { name: /^Title/ })).toHaveValue(NEW_TITLE);
  await section.getByRole('button', { name: 'Retry' }).click();
  await expect(section.getByText('Profile saved')).toBeVisible();
  await expect(panel.locator('.agent-panel-title')).toHaveText(NEW_TITLE);
});

test('a version conflict keeps the draft and the next save succeeds', async ({ page, request }) => {
  const panel = await openPanel(page);
  const section = await startEdit(panel);
  await section.getByRole('textbox', { name: /^Title/ }).fill(NEW_TITLE);
  await fault(request, 'conflict');
  await section.getByRole('button', { name: 'Save profile' }).click();
  await expect(section.getByText(/changed elsewhere/)).toBeVisible();
  await expect(section.getByRole('textbox', { name: /^Title/ })).toHaveValue(NEW_TITLE);
  await section.getByRole('button', { name: 'Save profile' }).click();
  await expect(section.getByText('Profile saved')).toBeVisible();
  await expect(panel.locator('.agent-panel-title')).toHaveText(NEW_TITLE);
});

test('the rail context menu opens the panel on the profile', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await page
    .getByRole('navigation', { name: 'Agents' })
    .getByRole('button', { name: `@${AGENT_HANDLE}` })
    .click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Edit profile' }).click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel).toBeVisible();
  await expect(profile(panel).getByRole('heading', { name: 'Profile' })).toBeFocused();
  expect(errors).toEqual([]);
});

test('the profile request carries only the changed field and the version', async ({ page }) => {
  const panel = await openPanel(page);
  const section = await startEdit(panel);
  await section.getByRole('textbox', { name: /^Title/ }).fill(NEW_TITLE);
  const sent = page.waitForRequest(
    (req) => req.method() === 'PATCH' && /\/v1\/agents\/[^/]+$/.test(req.url()),
  );
  await section.getByRole('button', { name: 'Save profile' }).click();
  expect((await sent).postDataJSON()).toEqual({ title: NEW_TITLE, expected_version: 4 });
});

test('Escape with unsaved edits keeps the panel open and the typed text', async ({ page }) => {
  const panel = await openPanel(page);
  const section = await startEdit(panel);
  const title = section.getByRole('textbox', { name: /^Title/ });
  await title.fill(NEW_TITLE);
  await title.press('Escape');
  await expect(panel).toBeVisible();
  await expect(title).toHaveValue(NEW_TITLE);
  await expect(section.getByRole('button', { name: 'Save profile' })).toBeEnabled();
});

test('Escape on a clean draft returns to read mode and keeps the panel open', async ({ page }) => {
  const panel = await openPanel(page);
  const section = await startEdit(panel);
  await section.getByRole('textbox', { name: /^Title/ }).press('Escape');
  await expect(section.getByRole('button', { name: 'Edit profile' })).toBeFocused();
  await expect(section.getByRole('textbox')).toHaveCount(0);
  await expect(panel).toBeVisible();
});

for (const modifier of ['Control', 'Meta']) {
  test(`${modifier}+Enter saves from the description (AC 11)`, async ({ page }) => {
    const panel = await openPanel(page);
    const section = await startEdit(panel);
    const description = section.getByRole('textbox', { name: /^Description/ });
    await description.fill('Triages every inbound request');
    const sent = page.waitForRequest(
      (req) => req.method() === 'PATCH' && /\/v1\/agents\/[^/]+$/.test(req.url()),
    );
    await description.press(`${modifier}+Enter`);
    expect((await sent).postDataJSON()).toEqual({
      description: 'Triages every inbound request',
      expected_version: 4,
    });
    await expect(section.getByText('Profile saved')).toBeVisible();
  });
}

test('the Profile saved live region stays mounted and gets its text on save', async ({ page }) => {
  const panel = await openPanel(page);
  const section = profile(panel);
  // the conflict and unsaved-edits line is a second status region in edit mode
  const status = section.locator('p.profile-status[role="status"]');
  await expect(status).toBeEmpty();
  const node = await status.elementHandle();
  await section.getByRole('button', { name: 'Edit profile' }).click();
  await section.getByRole('textbox', { name: /^Title/ }).fill(NEW_TITLE);
  await section.getByRole('button', { name: 'Save profile' }).click();
  await expect(status).toHaveText('Profile saved');
  expect(await node?.evaluate((el) => el.isConnected)).toBe(true);
  await expect(status).toBeEmpty({ timeout: 8000 });
});

test('long instructions are clamped to four lines with Show all and Show less (AC 4)', async ({
  page,
}) => {
  const panel = await openPanel(page);
  const section = await startEdit(panel);
  const lines = Array.from({ length: 12 }, (_, i) => `Rule ${i + 1}`).join('\n');
  await section.getByRole('textbox', { name: /^Instructions/ }).fill(lines);
  await section.getByRole('button', { name: 'Save profile' }).click();
  const toggle = section.getByRole('button', { name: 'Show all' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const text = page.locator(`[id="${await toggle.getAttribute('aria-controls')}"]`);
  const collapsed = (await text.boundingBox())?.height ?? 0;
  expect(collapsed).toBeLessThanOrEqual(96);
  await toggle.click();
  const less = section.getByRole('button', { name: 'Show less' });
  await expect(less).toHaveAttribute('aria-expanded', 'true');
  await expect
    .poll(async () => (await text.boundingBox())?.height ?? 0)
    .toBeGreaterThan(collapsed * 2);
  await less.click();
  await expect(section.getByRole('button', { name: 'Show all' })).toBeVisible();
});

const MOBILE_VIEWPORT = { width: 390, height: 844 };
const SHORT_HEIGHT = 500;
const TAP_TARGET = 44;
const LONG_INSTRUCTIONS = Array.from({ length: 60 }, (_, i) => `Rule ${i + 1}`).join('\n');

test.describe('mobile sheet (390x844)', () => {
  test.use({ viewport: MOBILE_VIEWPORT });

  async function openSheet(page: Page): Promise<Locator> {
    await signIn(page);
    await page.locator('.chat-header-toggle').click();
    const sheet = page.getByRole('dialog', { name: PANEL_NAME });
    await expect(sheet).toBeVisible();
    return sheet;
  }

  /** Whether the locator's box lies fully inside the viewport. */
  async function inViewport(page: Page, target: Locator): Promise<boolean> {
    const box = await target.boundingBox();
    const view = page.viewportSize();
    if (!box || !view) return false;
    return box.y >= 0 && box.y + box.height <= view.height && box.width > 0;
  }

  test('editing in the full-screen sheet keeps the footer in reach and Save works', async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    const sheet = await openSheet(page);
    const sheetBox = await sheet.boundingBox();
    expect(sheetBox).toMatchObject({ x: 0, y: 0, ...MOBILE_VIEWPORT });

    const section = await startEdit(sheet);
    const instructions = section.getByRole('textbox', { name: /^Instructions/ });
    await instructions.fill(LONG_INSTRUCTIONS);
    const save = section.getByRole('button', { name: 'Save profile' });
    const cancel = section.getByRole('button', { name: 'Cancel' });

    // the instructions field is capped and scrolls on its own
    const scrolls = await instructions.evaluate((el) => el.scrollHeight > el.clientHeight);
    expect(scrolls).toBe(true);
    await instructions.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    expect(await inViewport(page, save)).toBe(true);
    expect(await inViewport(page, cancel)).toBe(true);

    // on a short screen (on-screen keyboard open) the footer stays pinned while the body scrolls
    await page.setViewportSize({ width: MOBILE_VIEWPORT.width, height: SHORT_HEIGHT });
    const body = sheet.locator('.agent-panel-body');
    for (const top of [0, 100]) {
      await body.evaluate((el, value) => {
        el.scrollTop = value;
      }, top);
      expect(await inViewport(page, save)).toBe(true);
      expect(await inViewport(page, cancel)).toBe(true);
    }

    for (const button of [cancel, save]) {
      expect((await button.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(TAP_TARGET);
    }

    await section.getByRole('textbox', { name: /^Title/ }).fill(NEW_TITLE);
    await save.click();
    await expect(section.getByText('Profile saved')).toBeVisible();
    await expect(sheet.locator('.agent-panel-title')).toHaveText(NEW_TITLE);
    expect(errors).toEqual([]);
  });

  test('Escape with unsaved edits keeps the sheet open and the typed text', async ({ page }) => {
    const sheet = await openSheet(page);
    const section = await startEdit(sheet);
    const instructions = section.getByRole('textbox', { name: /^Instructions/ });
    await instructions.fill('Keep this draft');
    await instructions.press('Escape');
    await expect(sheet).toBeVisible();
    await expect(instructions).toHaveValue('Keep this draft');
    await expect(section.getByRole('button', { name: 'Save profile' })).toBeEnabled();
  });
});
