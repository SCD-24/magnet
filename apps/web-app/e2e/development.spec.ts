import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import {
  DEV_SETTINGS,
  onDevSettingKeys,
  type DevSettingValue,
} from '../../../packages/api-contract/src/dev-settings';
import { DEV_STANDARDS } from '../../../packages/api-contract/src/dev-standards';
import { ACCESS_TOKEN } from './mock/oidc';
import { collectPageErrors, signIn } from './support/a11y';
import { backToChat, openSettingsPage, settingsLink, settingsNav } from './support/settings';
import { AGENT_HANDLE, MENU_TRIGGER, MOCK_URL } from './support/visual';

const ME = `${MOCK_URL}/v1/me/development`;
const AUTH = { Authorization: `Bearer ${ACCESS_TOKEN}` };
const PANEL_NAME = `@${AGENT_HANDLE} details`;
/** Keys the Development page shows as text only: the Account page edits them. */
const ACCOUNT_KEYS: string[] = ['follow_up', 'follow_up_days'];
/** Label of the coding standard the editor specs change. */
const FILE_LINES = DEV_STANDARDS.coding.max_file_lines?.label ?? '';
const GATE_SENTENCE = 'This lets pull requests open without waiting for the gate.';

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  await control(request, { on: true });
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

/** Switches the mock's development routes on or off, and the step-up it has. */
async function control(
  request: APIRequestContext,
  data: { on: boolean; stepUp?: boolean },
): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/development`, { data });
  expect(response.ok()).toBe(true);
}

/** A default as the page words it. */
function worded(value: DevSettingValue): string {
  if (value === null) return 'not set';
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  if (Array.isArray(value)) return value.length === 0 ? 'none' : value.join(', ');
  return String(value);
}

/** The label of a key of the catalogue. */
const label = (key: keyof typeof DEV_SETTINGS): string => DEV_SETTINGS[key].label;

/**
 * Leaves the Development page and opens it again, so the page reads its values again. The app
 * probes the feature each time the session becomes ready, so a browser reload keeps the surfaces.
 */
async function reopen(page: Page): Promise<void> {
  await backToChat(page);
  await openSettingsPage(page, 'Development', 'development');
}

/** Runs `act` and resolves with the response of the PUT it sends to `url`. */
async function putAfter(page: Page, url: string, act: () => Promise<void>) {
  const done = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url() === url);
  await act();
  return done;
}

async function openAgentSection(page: Page): Promise<Locator> {
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: 'Development', exact: true }).click();
  return panel;
}

/** The row of the agent's Development section that holds the key's control. */
const row = (panel: Locator, key: keyof typeof DEV_SETTINGS): Locator =>
  panel
    .locator('.dev-setting-row')
    .filter({ has: panel.page().getByText(label(key), { exact: true }) });

test('the sidebar has no Development link while the deployment has the feature off', async ({
  page,
  request,
}) => {
  await control(request, { on: false });
  const errors = collectPageErrors(page);
  await signIn(page);
  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(settingsLink(page, 'Account')).toBeVisible();
  await expect(settingsNav(page).getByRole('link', { name: 'Development' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('the page lists every key that is on with its catalogue label and default', async ({
  page,
}) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await openSettingsPage(page, 'Development', 'development');
  await expect(page.getByRole('heading', { name: 'Development', level: 1 })).toBeVisible();
  const shown = onDevSettingKeys().filter((key) => DEV_SETTINGS[key].scopes.includes('user'));
  expect(shown.length).toBeGreaterThan(0);
  for (const key of shown) {
    const spec = DEV_SETTINGS[key];
    const item = page
      .locator('.dev-setting')
      .filter({ has: page.getByText(spec.label, { exact: true }) });
    await expect(item).toHaveCount(1);
    if (!ACCOUNT_KEYS.includes(key)) {
      await expect(item).toContainText(`Default: ${worded(spec.default)}`);
    }
  }
  expect(errors).toEqual([]);
});

test('a browser reload on the Development page keeps its surfaces', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await openSettingsPage(page, 'Development', 'development');
  await page.reload();
  await expect(page).toHaveURL(/\/settings\/development$/);
  await expect(page.getByRole('heading', { name: 'Development', level: 1 })).toBeVisible();
  await expect(page.getByRole('form', { name: 'Standards' })).toBeVisible();
  await expect(settingsLink(page, 'Development')).toBeVisible();
  expect(errors).toEqual([]);
});

test('a changed switch and a changed number are each saved with one PUT and survive leaving the page', async ({
  page,
}) => {
  const errors = collectPageErrors(page);
  const puts: unknown[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PUT' && req.url() === ME) puts.push(req.postDataJSON());
  });
  await signIn(page);
  await openSettingsPage(page, 'Development', 'development');
  const flag = page.getByRole('checkbox', { name: label('test_first') });
  const count = page.getByRole('spinbutton', { name: label('verify_attempts') });
  await expect(flag).not.toBeChecked();
  await putAfter(page, ME, () => flag.click());
  await expect(flag).toBeChecked();
  await putAfter(page, ME, async () => {
    await count.fill('5');
    await count.press('Enter');
  });
  expect(puts).toEqual([{ set: { test_first: true } }, { set: { verify_attempts: 5 } }]);
  await reopen(page);
  await expect(page.getByRole('checkbox', { name: label('test_first') })).toBeChecked();
  await expect(page.getByRole('spinbutton', { name: label('verify_attempts') })).toHaveValue('5');
  expect(errors).toEqual([]);
});

test('without a step-up, switching the gate off shows the refusal and the value stays on', async ({
  page,
  request,
}) => {
  await control(request, { on: true, stepUp: false });
  const errors = collectPageErrors(page);
  await signIn(page);
  await openSettingsPage(page, 'Development', 'development');
  const gate = page.getByRole('checkbox', { name: label('require_gate') });
  await putAfter(page, ME, () => gate.click());
  await expect(gate).toBeChecked();
  const refused = await putAfter(page, ME, () => gate.click());
  expect(refused.status()).toBe(403);
  const notice = page.getByRole('status').filter({ hasText: GATE_SENTENCE });
  await expect(notice.getByRole('button', { name: "Confirm it's you" })).toBeVisible();
  await expect(gate).toBeChecked();
  await reopen(page);
  await expect(page.getByRole('checkbox', { name: label('require_gate') })).toBeChecked();
  expect(errors).toEqual([]);
});

test('the agent panel shows an agent value with its source and clears it back to the user value', async ({
  page,
  request,
}) => {
  const put = await request.put(ME, { headers: AUTH, data: { set: { verify_attempts: 5 } } });
  expect(put.ok()).toBe(true);
  const errors = collectPageErrors(page);
  await signIn(page);
  const panel = await openAgentSection(page);
  const attempts = row(panel, 'verify_attempts');
  await expect(attempts.getByText('Now from: your default')).toBeVisible();
  await expect(attempts.getByRole('spinbutton')).toHaveValue('5');
  const agentUrl = new RegExp(`/v1/agents/[^/]+/development$`);
  const saved = page.waitForResponse(
    (r) => r.request().method() === 'PUT' && agentUrl.test(r.url()),
  );
  await attempts.getByRole('spinbutton').fill('7');
  await attempts.getByRole('spinbutton').press('Enter');
  expect((await saved).ok()).toBe(true);
  await expect(attempts.getByText('Now from: this agent')).toBeVisible();
  await expect(attempts.getByRole('spinbutton')).toHaveValue('7');
  await attempts
    .getByRole('button', { name: `Use my default: ${label('verify_attempts')}` })
    .click();
  await expect(attempts.getByText('Now from: your default')).toBeVisible();
  await expect(attempts.getByRole('spinbutton')).toHaveValue('5');
  expect(errors).toEqual([]);
});

test.describe('the standards editor', () => {
  async function openEditor(page: Page): Promise<Locator> {
    await signIn(page);
    await openSettingsPage(page, 'Development', 'development');
    const form = page.getByRole('form', { name: 'Standards' });
    await expect(form).toBeVisible();
    await form.getByRole('button', { name: 'Coding', exact: true }).click();
    return form;
  }

  test('saves a document and shows it after the page is opened again', async ({ page }) => {
    const errors = collectPageErrors(page);
    const form = await openEditor(page);
    await form.getByLabel(FILE_LINES, { exact: true }).fill('300');
    const saved = page.waitForResponse(
      (r) => r.request().method() === 'PUT' && r.url().endsWith('/development/standards'),
    );
    await form.getByRole('button', { name: 'Save standards' }).click();
    expect((await saved).status()).toBe(200);
    await expect(form.getByRole('button', { name: 'Save standards' })).toBeDisabled();
    await reopen(page);
    const again = page.getByRole('form', { name: 'Standards' });
    await again.getByRole('button', { name: 'Coding', exact: true }).click();
    await expect(again.getByLabel(FILE_LINES, { exact: true })).toHaveValue('300');
    expect(errors).toEqual([]);
  });

  test('refuses a value outside its range and the server answers standards_invalid', async ({
    page,
    request,
  }) => {
    const errors = collectPageErrors(page);
    const form = await openEditor(page);
    await form.getByLabel(FILE_LINES, { exact: true }).fill('10');
    await expect(form.getByText('Not valid: coding.max_file_lines.')).toBeVisible();
    await expect(form.getByRole('button', { name: 'Save standards' })).toBeDisabled();
    const refused = await request.put(`${ME}/standards`, {
      headers: AUTH,
      data: { doc: { coding: { max_file_lines: 10 } } },
    });
    expect(refused.status()).toBe(422);
    expect(await refused.json()).toMatchObject({
      code: 'standards_invalid',
      path: 'doc.coding.max_file_lines',
    });
    expect(errors).toEqual([]);
  });
});
