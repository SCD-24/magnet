import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations } from './support/a11y';
import {
  configureWebSearch,
  openSettings,
  receivedWebSearch,
  resetWebSearchMock,
  SETTINGS_PAGE,
} from './support/webSearch';

const KEY = 'BSA-secret-k9x2';
const KEY_HINT = 'k9x2';
/** The mock rejects this key with invalid_api_key. */
const BAD_KEY = 'bad-key';
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const MIN_TOUCH_TARGET = 44;
const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  phone: MOBILE_VIEWPORT,
};

resetWebSearchMock();

async function openRow(page: Page): Promise<Locator> {
  const row = (await openSettings(page)).locator('#web-search');
  await expect(row.getByRole('heading', { name: 'Web search' })).toBeVisible();
  return row;
}

/** Opens the in-place entry (Add key when Off, Replace key when On) unless it is already open. */
async function openEntry(row: Locator): Promise<Locator> {
  const field = row.getByLabel(/Brave Search API key/);
  if ((await field.count()) === 0) {
    await row.getByRole('button', { name: /^(Add|Replace) key/ }).click();
  }
  return field;
}

async function saveKey(row: Locator, key: string): Promise<void> {
  await (await openEntry(row)).fill(key);
  await row.getByRole('button', { name: 'Save key', exact: true }).click();
}

const heading = (row: Locator): Locator => row.getByRole('heading', { name: 'Brave Search' });

test('the Web search row is hidden when the deployment has no search provider', async ({
  page,
}) => {
  const errors = collectPageErrors(page);
  const settings = await openSettings(page);
  await expect(settings.getByRole('heading', { name: 'Model providers' })).toBeVisible();
  await expect(settings.getByRole('heading', { name: 'Web search' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('Off shows the help copy, an Add key button and where to get a key', async ({
  page,
  request,
}) => {
  await configureWebSearch(request, { available: true });
  const row = await openRow(page);
  await expect(row).toContainText('Off');
  await expect(row.getByText('Add a key to let agents search the web.')).toHaveClass(
    'settings-help',
  );
  await expect(row).not.toContainText('Status:');
  await expect(row.getByRole('link', { name: /Get a key/ })).toHaveAttribute(
    'href',
    'https://brave.com/search/api/',
  );
  await expect(row.getByLabel('Brave Search API key')).toHaveCount(0);
  await expect(row.getByRole('button', { name: /^Add key/ })).toBeVisible();
  await expect(row.getByRole('button', { name: /^Add key/ })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await openEntry(row);
  await expect(row.getByLabel('Brave Search API key')).toHaveAttribute('type', 'password');
  await expect(row.getByRole('button', { name: 'Save key' })).toBeDisabled();
});

test('saving a key turns it On with a hint, announces it in the row and focuses the heading', async ({
  page,
  request,
}) => {
  const errors = collectPageErrors(page);
  await configureWebSearch(request, { available: true });
  const row = await openRow(page);
  await saveKey(row, KEY);
  await expect(row).toContainText('On');
  await expect(row).toContainText(KEY_HINT);
  await expect(row).not.toContainText(KEY);
  await expect(row.getByLabel(/Brave Search API key/)).toHaveCount(0);
  await expect(heading(row)).toBeFocused();
  await expect(row.getByRole('status')).toHaveText('Web search key saved.');
  const providers = page.locator(SETTINGS_PAGE).getByRole('region', { name: 'Model providers' });
  await expect(providers.getByRole('status')).toHaveText('');
  await expect(row.getByRole('button', { name: /^Replace key/ })).toBeVisible();
  expect((await receivedWebSearch(request)).saved).toEqual([KEY]);
  expect(errors).toEqual([]);
});

test('Remove asks first: Cancel keeps the key and refocuses Remove', async ({ page, request }) => {
  await configureWebSearch(request, { available: true, connected: true });
  const row = await openRow(page);
  await row.getByRole('button', { name: 'Remove web search key' }).click();
  const confirm = row.getByRole('group', { name: 'Confirm removing the web search key' });
  await expect(confirm).toContainText('Remove web search key?');
  await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(row.getByRole('button', { name: 'Remove web search key' })).toBeFocused();
  await expect(row).toContainText('On');
  expect((await receivedWebSearch(request)).removals).toBe(0);
});

test('confirming Remove turns it Off and focuses the heading', async ({ page, request }) => {
  const errors = collectPageErrors(page);
  await configureWebSearch(request, { available: true, connected: true });
  const row = await openRow(page);
  await row.getByRole('button', { name: 'Remove web search key' }).click();
  await row.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(row).toContainText('Off');
  await expect(row.getByRole('button', { name: /Remove/ })).toHaveCount(0);
  await expect(heading(row)).toBeFocused();
  await expect(row.getByRole('status')).toHaveText('Web search key removed.');
  expect((await receivedWebSearch(request)).removals).toBe(1);
  expect(errors).toEqual([]);
});

test('a rejected key keeps the typed value, shows the error and focuses the field', async ({
  page,
  request,
}) => {
  await configureWebSearch(request, { available: true });
  const row = await openRow(page);
  await saveKey(row, BAD_KEY);
  const field = row.getByLabel('Brave Search API key');
  await expect(row.getByRole('alert')).toContainText('That key was rejected');
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(field).toHaveValue(BAD_KEY);
  await expect(field).toBeFocused();
  await expect(row).toContainText('Off');
  expect((await receivedWebSearch(request)).connected).toBe(false);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`axe: web search row Off, error and On (${scheme})`, async ({ page, request }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await configureWebSearch(request, { available: true });
    const row = await openRow(page);
    await expectNoSeriousViolations(page, SETTINGS_PAGE);
    await saveKey(row, BAD_KEY);
    await expect(row.getByRole('alert')).toBeVisible();
    await expectNoSeriousViolations(page, SETTINGS_PAGE);
    await saveKey(row, KEY);
    await expect(row).toContainText('On');
    await expectNoSeriousViolations(page, SETTINGS_PAGE);
  });
}

for (const [name, viewport] of Object.entries(VIEWPORTS)) {
  test(`Escape in the Remove question cancels it first, then leaves Settings open (${name})`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize(viewport);
    await configureWebSearch(request, { available: true });
    const row = await openRow(page);
    await saveKey(row, KEY);
    const status = row.getByRole('status');
    await expect(status).toHaveText('Web search key saved.');
    const trigger = row.getByRole('button', { name: 'Remove web search key' });
    await trigger.click();
    const confirm = row.getByRole('group', { name: 'Confirm removing the web search key' });
    await expect(confirm).toBeVisible();
    await expect(row.getByText('Web search key saved.')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Settings' })).toBeVisible();
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page).toHaveURL(/\/settings\/account$/);
  });
}

test.describe('on a phone', () => {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('the key field and its buttons are at least 44px tall', async ({ page, request }) => {
    await configureWebSearch(request, { available: true, connected: true });
    const row = await openRow(page);
    await row.getByRole('button', { name: /^Replace key/ }).click();
    const targets = [
      await openEntry(row),
      row.getByRole('button', { name: /^Replace key/ }),
      row.getByRole('link', { name: /Get a key/ }),
      row.getByRole('button', { name: 'Remove web search key' }),
    ];
    for (const target of targets) {
      const box = await target.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
    }
    await expectNoSeriousViolations(page, SETTINGS_PAGE);
  });
});
