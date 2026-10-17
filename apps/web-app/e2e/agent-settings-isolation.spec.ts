import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { AGENT_A_ID, AGENT_B_ID } from './mock/ids';
import { ACCESS_TOKEN } from './mock/oidc';
import { collectPageErrors, signIn } from './support/a11y';

/** Agent A is the fixture agent pinned to GPT-4o; agent B is unpinned with its own prefs. */
const A_HANDLE = 'triage-bot';
const B_HANDLE = 'second-bot';
const A_ID = AGENT_A_ID;
const B_ID = AGENT_B_ID;
const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
const SLOW_MS = 1500;
const SONNET_LABEL = 'Claude Sonnet 4';
const SONNET_ID = 'claude-sonnet-4';
const UNPINNED_LABEL = 'Platform default (not pinned)';
const DEFAULT_BADGE = 'Default model';
const SAVE_PREFS = 'Save notification settings';
const MODEL_PUT = /\/agents\/[^/]+\/model$/;
const PREFS_PUT = /\/agents\/[^/]+\/notification-prefs$/;

interface PrefValues {
  from: string;
  to: string;
  zone: string;
  batch: string;
}

const A_PREFS: PrefValues = { from: '22:00', to: '07:00', zone: 'Europe/Paris', batch: '900' };
const B_PREFS: PrefValues = { from: '01:00', to: '02:00', zone: 'Asia/Tokyo', batch: '3600' };
const A_EDITED: PrefValues = { ...A_PREFS, from: '23:30', batch: '1800' };

interface LoggedWrite {
  method: string;
  path: string;
  agentId: string | null;
}

function region(page: Page, handle: string, kind: 'Model' | 'Notifications'): Locator {
  return page.getByRole('region', { name: `${kind} for @${handle}` });
}

function modelSelect(page: Page, handle: string): Locator {
  return region(page, handle, 'Model').getByRole('combobox', { name: 'Model' });
}

function railBadge(page: Page, id: string): Locator {
  return page.locator(`nav[aria-label=Agents] [data-agent-id="${id}"] .rail-item-model`);
}

function headerBadge(page: Page, model: string): Locator {
  return page.getByRole('button', { name: `Model: ${model}` });
}

/** Opens the agent panel from the header toggle (agent A is selected first). */
async function openPanel(page: Page): Promise<void> {
  await signIn(page);
  await page.locator('.chat-header-toggle').click();
  await expect(page.getByRole('complementary', { name: `@${A_HANDLE} details` })).toBeVisible();
}

async function switchTo(page: Page, handle: string): Promise<void> {
  const rail = page.getByRole('navigation', { name: 'Agents' });
  await rail.getByRole('button', { name: `@${handle}` }).click();
  await expect(page.getByRole('complementary', { name: `@${handle} details` })).toBeVisible();
}

async function pinSonnetOnA(page: Page): Promise<void> {
  await modelSelect(page, A_HANDLE).click();
  await page.getByRole('option', { name: new RegExp(`^${SONNET_LABEL}`) }).click();
  await page.getByRole('button', { name: 'Save model' }).click();
  await page.getByRole('button', { name: 'Confirm and save' }).click();
}

async function expectPrefs(page: Page, handle: string, want: PrefValues): Promise<void> {
  const section = region(page, handle, 'Notifications');
  await expect(section.getByLabel('From', { exact: true })).toHaveValue(want.from);
  await expect(section.getByLabel('To', { exact: true })).toHaveValue(want.to);
  await expect(section.getByLabel('Time zone')).toHaveValue(want.zone);
  await expect(section.getByLabel('Batch notifications every')).toHaveValue(want.batch);
}

/** Edits A's quiet start and batch window, then clicks Save (does not wait for the result). */
async function editAndSaveAPrefs(page: Page): Promise<void> {
  const section = region(page, A_HANDLE, 'Notifications');
  await expect(section.getByLabel('From', { exact: true })).toBeEnabled();
  await section.getByLabel('From', { exact: true }).fill(A_EDITED.from);
  await section.getByLabel('Batch notifications every').selectOption(A_EDITED.batch);
  await section.getByRole('button', { name: SAVE_PREFS }).click();
}

async function writes(request: APIRequestContext): Promise<LoggedWrite[]> {
  const response = await request.get(`${MOCK_URL}/__mock/requests`);
  return ((await response.json()) as { requests: LoggedWrite[] }).requests;
}

/** Asserts the mock saw writes for A only: some for A and none, ever, for B. */
async function expectOnlyAWritten(request: APIRequestContext): Promise<void> {
  const log = await writes(request);
  expect(log.some((entry) => entry.agentId === A_ID)).toBe(true);
  expect(log.filter((entry) => entry.agentId !== A_ID)).toEqual([]);
}

async function expectWriteReceived(request: APIRequestContext): Promise<void> {
  await expect.poll(async () => (await writes(request)).length).toBeGreaterThan(0);
}

async function post(request: APIRequestContext, path: string, data: object): Promise<void> {
  const response = await request.post(`${MOCK_URL}${path}`, { data });
  expect(response.ok()).toBe(true);
}

/** Lets React flush any state update caused by a response that just arrived. */
async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const frame = (): Promise<unknown> => new Promise((done) => requestAnimationFrame(done));
    await frame();
    await frame();
  });
}

/** Asserts B's model section, header badge and rail badge show B's original, unpinned state. */
async function expectBModelOriginal(page: Page): Promise<void> {
  await expect(region(page, B_HANDLE, 'Model').getByRole('heading')).toBeVisible();
  await expect(modelSelect(page, B_HANDLE)).toHaveValue(UNPINNED_LABEL);
  await expect(region(page, B_HANDLE, 'Model').locator('.settings-status')).toHaveText('');
  await expect(headerBadge(page, DEFAULT_BADGE)).toBeVisible();
  await expect(railBadge(page, B_ID)).toHaveText(DEFAULT_BADGE);
}

interface Snapshot {
  heading: string;
  values: string[];
}

/** Records the notification section's heading and field values on every DOM change. */
async function watchNotifications(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen: Snapshot[] = [];
    (window as unknown as { __seen: Snapshot[] }).__seen = seen;
    new MutationObserver(() => {
      const section = document.querySelector('[aria-labelledby="notifications-heading"]');
      const heading = section?.querySelector('h3')?.textContent ?? '';
      const fields = Array.from(section?.querySelectorAll('input, select') ?? []);
      const values = fields.map((field) => (field as HTMLInputElement).value);
      seen.push({ heading, values });
    }).observe(document.body, { subtree: true, childList: true, attributes: true });
  });
}

async function seenNotifications(page: Page): Promise<Snapshot[]> {
  return page.evaluate(() => (window as unknown as { __seen: Snapshot[] }).__seen);
}

test.beforeEach(async ({ request }) => {
  await post(request, '/__mock/reset', {});
  await post(request, '/__mock/seed', { agents: 'two' });
});
test.afterEach(async ({ request }) => {
  await post(request, '/__mock/reset', {});
});

type Fixtures = { page: Page; request: APIRequestContext };

function modelStatus(page: Page, handle: string): Locator {
  return region(page, handle, 'Model').locator('.settings-status');
}

function prefsStatus(page: Page, handle: string): Locator {
  return region(page, handle, 'Notifications').getByRole('status');
}

async function pinOnAKeepsBUnchanged({ page, request }: Fixtures): Promise<void> {
  const errors = collectPageErrors(page);
  await openPanel(page);
  await pinSonnetOnA(page);
  await expect(modelStatus(page, A_HANDLE)).toHaveText('Model saved.');
  await expect(headerBadge(page, SONNET_ID)).toBeVisible();
  await expect(railBadge(page, A_ID)).toHaveText(SONNET_ID);
  await switchTo(page, B_HANDLE);
  await expectBModelOriginal(page);
  await expect(railBadge(page, A_ID)).toHaveText(SONNET_ID);
  await expectOnlyAWritten(request);
  expect(errors).toEqual([]);
}

async function staleConflictOnA({ page, request }: Fixtures): Promise<void> {
  const errors = collectPageErrors(page);
  await post(request, '/__mock/outcome', { outcome: 'conflict' });
  await openPanel(page);
  await modelSelect(page, A_HANDLE).click();
  await page.getByRole('option', { name: UNPINNED_LABEL }).click();
  await page.getByRole('button', { name: 'Save model' }).click();
  await expect(page.getByText(/changed elsewhere/)).toBeVisible();
  await expect(modelSelect(page, A_HANDLE)).toHaveValue(SONNET_LABEL);
  await expect(headerBadge(page, SONNET_ID)).toBeVisible();
  await expect(railBadge(page, A_ID)).toHaveText(SONNET_ID);
  await switchTo(page, B_HANDLE);
  await expectBModelOriginal(page);
  await expectOnlyAWritten(request);
  expect(errors).toEqual([]);
}

async function slowModelSaveOnA({ page, request }: Fixtures): Promise<void> {
  const errors = collectPageErrors(page);
  await post(request, '/__mock/put-delay', { agentId: A_ID, ms: SLOW_MS });
  await openPanel(page);
  const response = page.waitForResponse((res) => MODEL_PUT.test(res.url()));
  await pinSonnetOnA(page);
  await expectWriteReceived(request);
  await switchTo(page, B_HANDLE);
  await expectBModelOriginal(page);
  await response;
  await expect(railBadge(page, A_ID)).toHaveText(SONNET_ID);
  await expectBModelOriginal(page);
  await switchTo(page, A_HANDLE);
  await expect(modelSelect(page, A_HANDLE)).toHaveValue(SONNET_LABEL);
  await expectOnlyAWritten(request);
  expect(errors).toEqual([]);
}

async function prefsOnANeverShowOnB({ page, request }: Fixtures): Promise<void> {
  const errors = collectPageErrors(page);
  await openPanel(page);
  await editAndSaveAPrefs(page);
  await expect(prefsStatus(page, A_HANDLE)).toHaveText('Saved.');
  await watchNotifications(page);
  await switchTo(page, B_HANDLE);
  await expectPrefs(page, B_HANDLE, B_PREFS);
  const forB = (await seenNotifications(page)).filter((s) => s.heading.includes(B_HANDLE));
  expect(forB.length).toBeGreaterThan(0);
  const shown = forB.flatMap((s) => s.values);
  expect(shown).not.toContain(A_EDITED.from);
  expect(shown).not.toContain(A_EDITED.batch);
  await expectOnlyAWritten(request);
  expect(errors).toEqual([]);
}

async function slowPrefsSaveOnA({ page, request }: Fixtures): Promise<void> {
  const errors = collectPageErrors(page);
  await post(request, '/__mock/put-delay', { agentId: A_ID, ms: SLOW_MS });
  await openPanel(page);
  const response = page.waitForResponse((res) => PREFS_PUT.test(res.url()));
  await editAndSaveAPrefs(page);
  await expectWriteReceived(request);
  await switchTo(page, B_HANDLE);
  await expectPrefs(page, B_HANDLE, B_PREFS);
  await response;
  await settle(page);
  await expectPrefs(page, B_HANDLE, B_PREFS);
  await expect(prefsStatus(page, B_HANDLE)).toHaveText('');
  await switchTo(page, A_HANDLE);
  await expectPrefs(page, A_HANDLE, A_EDITED);
  await expectOnlyAWritten(request);
  expect(errors).toEqual([]);
}

async function reloadKeepsSavedA({ page, request }: Fixtures): Promise<void> {
  const errors = collectPageErrors(page);
  await openPanel(page);
  await pinSonnetOnA(page);
  await expect(headerBadge(page, SONNET_ID)).toBeVisible();
  await editAndSaveAPrefs(page);
  await expect(prefsStatus(page, A_HANDLE)).toHaveText('Saved.');
  await page.reload();
  await page.locator('.chat-header-toggle').click();
  await expect(modelSelect(page, A_HANDLE)).toHaveValue(SONNET_LABEL);
  await expectPrefs(page, A_HANDLE, A_EDITED);
  await switchTo(page, B_HANDLE);
  await expectBModelOriginal(page);
  await expectPrefs(page, B_HANDLE, B_PREFS);
  await expectOnlyAWritten(request);
  expect(errors).toEqual([]);
}

async function expectNoAgentSettings(dialog: Locator): Promise<void> {
  await expect(dialog.getByRole('region', { name: /^(Model|Notifications) for @/ })).toHaveCount(0);
  await expect(dialog.getByRole('combobox', { name: 'Model' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: /^Save (model|notification)/ })).toHaveCount(0);
  await expect(dialog.getByLabel('Batch notifications every')).toHaveCount(0);
  await expect(dialog.getByLabel('Time zone')).toHaveCount(0);
}

async function settingsModalHasNoAgentSettings({ page }: Fixtures): Promise<void> {
  const errors = collectPageErrors(page);
  await openPanel(page);
  await page.getByRole('button', { name: 'Account menu for e2e-user' }).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await expect(dialog).toBeVisible();
  for (const tab of ['Account', 'Appearance', 'About']) {
    await dialog.getByRole('tab', { name: tab, exact: true }).click();
    await expect(dialog.getByRole('tabpanel', { name: tab })).toBeVisible();
    await expectNoAgentSettings(dialog);
  }
  expect(errors).toEqual([]);
}

const AUTH = { Authorization: `Bearer ${ACCESS_TOKEN}` };
const STALE_STATUS = 409;
const notificationsUrl = (id: string): string => `${MOCK_URL}/v1/agents/${id}/notifications`;
const versionedBody = (expected: number) => ({
  quiet_start_min: 60,
  quiet_end_min: 120,
  timezone: 'UTC',
  batch_window_secs: 300,
  expected_version: expected,
});

async function versionedRouteIsPerAgent({ request }: Fixtures): Promise<void> {
  const put = (expected: number) =>
    request.put(notificationsUrl(A_ID), { headers: AUTH, data: versionedBody(expected) });
  expect(await (await put(0)).json()).toMatchObject({ agent_id: A_ID, version: 1 });
  const stale = await put(0);
  expect(stale.status()).toBe(STALE_STATUS);
  expect(await stale.json()).toMatchObject({
    code: 'version_conflict',
    notifications: { agent_id: A_ID, version: 1, timezone: 'UTC' },
  });
  const other = await request.get(notificationsUrl(B_ID), { headers: AUTH });
  const want = { agent_id: B_ID, version: 0, timezone: 'Asia/Tokyo' };
  expect(await other.json()).toMatchObject(want);
  expect((await writes(request)).every((entry) => entry.agentId === A_ID)).toBe(true);
}

test.describe('per-agent settings isolation', () => {
  test('pinning a model on A leaves B and its badges unchanged', pinOnAKeepsBUnchanged);
  test('a stale 409 on A shows the winning pin on A only', staleConflictOnA);
  test('a slow model save on A is never applied to B’s view', slowModelSaveOnA);
  test('saving prefs on A never shows A’s values in B, even briefly', prefsOnANeverShowOnB);
  test('a slow prefs save on A is never applied to B’s view', slowPrefsSaveOnA);
  test('after a reload A shows what was saved and B is unchanged', reloadKeepsSavedA);
  test('the Account Settings modal holds no per-agent settings', settingsModalHasNoAgentSettings);
  test('the versioned notifications mock route is per agent and 409s', versionedRouteIsPerAgent);
});
