import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { MOCK_URL } from './support/visual';
import { collectPageErrors, expectNoSeriousViolations, signIn } from './support/a11y';

const PANEL_NAME = '@triage-bot details';
const STANDUP = 'Standup prep';
const EVENT = 'Triage new PRs';
const DAILY = 'Morning digest';
const ROUTINE_COUNT = 4;
const FULL_COUNT = 20;
const FAILED_SAVE = "Couldn't save the routine. Try again.";

type FaultTarget = 'routine-create' | 'routine-patch';

async function fault(
  request: APIRequestContext,
  target: FaultTarget,
  mode: 'ok' | 'fail-once',
): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/fault`, { data: { target, mode } });
  expect(response.ok()).toBe(true);
}

async function control(request: APIRequestContext, data: object): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/routines`, { data });
  expect(response.ok()).toBe(true);
}

async function openRoutines(page: Page): Promise<Locator> {
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel).toBeVisible();
  await panel.getByRole('tab', { name: 'Routines' }).click();
  const section = panel.getByRole('region', { name: 'Routines', exact: true });
  await expect(section).toBeVisible();
  await expect(section.getByRole('listitem').first()).toBeVisible();
  return section;
}

async function openAfterSignIn(page: Page): Promise<Locator> {
  await signIn(page);
  return openRoutines(page);
}

function rowOf(section: Locator, name: string): Locator {
  return section.getByRole('listitem').filter({ hasText: name }).first();
}

function editButton(section: Locator, name: string): Locator {
  return rowOf(section, name).getByRole('button', { name: 'Edit', exact: true });
}

function dialogOf(page: Page, name: string): Locator {
  return page.getByRole('dialog', { name });
}

async function openNew(page: Page, section: Locator): Promise<Locator> {
  await section.getByRole('button', { name: 'New routine' }).click();
  const dialog = dialogOf(page, 'New routine');
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openEdit(page: Page, section: Locator, name: string): Promise<Locator> {
  await editButton(section, name).click();
  const dialog = dialogOf(page, 'Edit routine');
  await expect(dialog).toBeVisible();
  return dialog;
}

function repeats(dialog: Locator, label: string): Locator {
  return dialog.getByRole('radio', { name: label, exact: true });
}

function submit(dialog: Locator, label: 'Create' | 'Save'): Locator {
  return dialog.getByRole('button', { name: label, exact: true });
}

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

function createTests(): void {
  test('creates a daily routine and returns focus to New routine', async ({ page }) => {
    const errors = collectPageErrors(page);
    const section = await openAfterSignIn(page);
    const dialog = await openNew(page, section);
    await expect(dialog.getByLabel('Name')).toBeFocused();
    await dialog.getByLabel('Name').fill('Evening wrap-up');
    await dialog.getByLabel('Prompt').fill('Summarise what happened today.');
    await expect(repeats(dialog, 'Daily')).toHaveAttribute('aria-checked', 'true');
    await dialog.getByLabel('Time', { exact: true }).fill('18:30');
    await expect(dialog.getByText('Every day at 18:30')).toBeVisible();
    await submit(dialog, 'Create').click();
    await expect(dialog).toHaveCount(0);
    await expect(section.getByRole('listitem')).toHaveCount(ROUTINE_COUNT + 1);
    const row = section.getByRole('listitem').first();
    await expect(row).toContainText('Evening wrap-up');
    await expect(row).toContainText('Every day at 18:30');
    await expect(row).toContainText('Results: chat');
    await expect(section.getByRole('button', { name: 'New routine' })).toBeFocused();
    await expect(section.getByRole('status')).toHaveText('Evening wrap-up created');
    await page.reload();
    const reloaded = await openRoutines(page);
    await expect(reloaded.getByRole('listitem')).toHaveCount(ROUTINE_COUNT + 1);
    await expect(reloaded).toContainText('Evening wrap-up');
    expect(errors).toEqual([]);
  });

  test('shows inline errors for an empty form and keeps the dialog open', async ({ page }) => {
    const section = await openAfterSignIn(page);
    const dialog = await openNew(page, section);
    await submit(dialog, 'Create').click();
    await expect(dialog.getByText('Give the routine a name.')).toBeVisible();
    await expect(dialog.getByText('Describe what the agent should do.')).toBeVisible();
    await expect(dialog.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true');
    await dialog.getByLabel('Name').fill('Named');
    await expect(dialog.getByText('Give the routine a name.')).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(section.getByRole('listitem')).toHaveCount(ROUTINE_COUNT);
  });
}

function presetTests(): void {
  test('each preset shows its own fields and a plain-words preview', async ({ page }) => {
    const dialog = await openNew(page, await openAfterSignIn(page));
    await repeats(dialog, 'Hourly').click();
    await dialog.getByLabel('Minutes past the hour').fill('15');
    await expect(dialog.getByText('Every hour at :15')).toBeVisible();
    await repeats(dialog, 'Weekdays').click();
    await dialog.getByLabel('Time', { exact: true }).fill('08:45');
    await expect(dialog.getByText('Weekdays at 08:45')).toBeVisible();
    await repeats(dialog, 'Weekly').click();
    await dialog.getByLabel('Day of the week').selectOption({ label: 'Friday' });
    await expect(dialog.getByText('Every Friday at 08:45')).toBeVisible();
    await repeats(dialog, 'Monthly').click();
    await dialog.getByLabel('Day of the month').selectOption('15');
    await expect(dialog.getByText('Monthly on the 15th at 08:45')).toBeVisible();
    await repeats(dialog, 'Custom').click();
    await expect(dialog.getByLabel('Cron expression')).toHaveValue('45 8 15 * *');
  });

  test('a bad cron expression is rejected inline', async ({ page }) => {
    const section = await openAfterSignIn(page);
    const dialog = await openNew(page, section);
    await dialog.getByLabel('Name').fill('Odd');
    await dialog.getByLabel('Prompt').fill('Do the odd thing.');
    await repeats(dialog, 'Custom').click();
    await dialog.getByLabel('Cron expression').fill('not a cron');
    await submit(dialog, 'Create').click();
    await expect(dialog.getByText(/Not a valid cron expression/)).toBeVisible();
    await dialog.getByLabel('Cron expression').fill('*/10 * * * *');
    await submit(dialog, 'Create').click();
    await expect(dialog).toHaveCount(0);
    await expect(rowOf(section, 'Odd')).toContainText('Every 10 minutes');
  });

  test('arrow keys move through the Repeats choices', async ({ page }) => {
    const dialog = await openNew(page, await openAfterSignIn(page));
    await repeats(dialog, 'Daily').focus();
    await page.keyboard.press('ArrowRight');
    await expect(repeats(dialog, 'Weekdays')).toBeFocused();
    await expect(repeats(dialog, 'Weekdays')).toHaveAttribute('aria-checked', 'true');
  });
}

function editTests(): void {
  test('edits a schedule routine and persists the change', async ({ page }) => {
    const section = await openAfterSignIn(page);
    const dialog = await openEdit(page, section, STANDUP);
    await expect(dialog.getByLabel('Name')).toHaveValue(STANDUP);
    await expect(repeats(dialog, 'Weekdays')).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByLabel('Time', { exact: true })).toHaveValue('08:30');
    await dialog.getByLabel('Name').fill('Standup notes');
    await dialog.getByLabel('Time', { exact: true }).fill('09:15');
    await submit(dialog, 'Save').click();
    await expect(dialog).toHaveCount(0);
    const row = rowOf(section, 'Standup notes');
    await expect(row).toContainText('Weekdays at 09:15');
    await expect(editButton(section, 'Standup notes')).toBeFocused();
    await expect(section.getByRole('listitem')).toHaveCount(ROUTINE_COUNT);
    await page.reload();
    await expect(rowOf(await openRoutines(page), 'Standup notes')).toContainText('09:15');
  });

  test('an event routine only edits name and prompt; the trigger is read-only', async ({
    page,
  }) => {
    const section = await openAfterSignIn(page);
    const dialog = await openEdit(page, section, EVENT);
    await expect(dialog.getByLabel('Event trigger')).toContainText('github.pull_request');
    await expect(dialog.getByRole('radiogroup')).toHaveCount(0);
    await expect(dialog.getByLabel('Timezone')).toHaveCount(0);
    await dialog.getByLabel('Prompt').fill('Label every new pull request.');
    await submit(dialog, 'Save').click();
    await expect(dialog).toHaveCount(0);
    await expect(rowOf(section, EVENT)).toContainText('Runs on events');
    const again = await openEdit(page, section, EVENT);
    await expect(again.getByLabel('Prompt')).toHaveValue('Label every new pull request.');
  });

  test('Cancel and Escape discard changes and return focus to Edit', async ({ page }) => {
    const section = await openAfterSignIn(page);
    const dialog = await openEdit(page, section, DAILY);
    await dialog.getByLabel('Name').fill('Discarded');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(editButton(section, DAILY)).toBeFocused();
    const second = await openEdit(page, section, DAILY);
    await expect(second.getByLabel('Name')).toHaveValue(DAILY);
    await page.keyboard.press('Escape');
    await expect(second).toHaveCount(0);
    await expect(editButton(section, DAILY)).toBeFocused();
  });
}

function failureTests(): void {
  test('a failed create keeps the form and can be retried', async ({ page, request }) => {
    const section = await openAfterSignIn(page);
    const dialog = await openNew(page, section);
    await dialog.getByLabel('Name').fill('Retry me');
    await dialog.getByLabel('Prompt').fill('Try again.');
    await fault(request, 'routine-create', 'fail-once');
    await submit(dialog, 'Create').click();
    await expect(dialog.getByRole('alert').filter({ hasText: FAILED_SAVE })).toBeVisible();
    await expect(dialog.getByLabel('Name')).toHaveValue('Retry me');
    await submit(dialog, 'Create').click();
    await expect(dialog).toHaveCount(0);
    await expect(rowOf(section, 'Retry me')).toBeVisible();
  });

  test('creating past the limit explains it', async ({ page, request }) => {
    await control(request, { routines: 'full' });
    const section = await openAfterSignIn(page);
    await expect(section.getByRole('listitem').first()).toBeVisible();
    const dialog = await openNew(page, section);
    await dialog.getByLabel('Name').fill('One too many');
    await dialog.getByLabel('Prompt').fill('Nope.');
    await submit(dialog, 'Create').click();
    await expect(dialog.getByText(/limit of 20 routines/)).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(section.getByRole('listitem')).toHaveCount(FULL_COUNT);
  });

  test('saving a routine changed elsewhere shows a stale message', async ({ page, request }) => {
    const section = await openAfterSignIn(page);
    const dialog = await openEdit(page, section, STANDUP);
    await control(request, { external: { name: STANDUP, enabled: false } });
    await dialog.getByLabel('Name').fill('Stale edit');
    await submit(dialog, 'Save').click();
    await expect(dialog.getByText(/changed elsewhere/)).toBeVisible();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(rowOf(section, STANDUP)).toContainText('Paused');
  });
}

const ROOM = 'Launch plan';
const ROOM_ID = 'e2e-room-launch';

function delivery(dialog: Locator, label: string): Locator {
  return dialog.getByRole('group', { name: 'Send results to' }).getByRole('radio', { name: label });
}

function deliveryTests(): void {
  test('sends results to a room the agent is in, chosen by keyboard', async ({ page }) => {
    const section = await openAfterSignIn(page);
    const dialog = await openNew(page, section);
    await dialog.getByLabel('Name').fill('Room digest');
    await dialog.getByLabel('Prompt').fill('Post the digest.');
    await expect(delivery(dialog, 'Chat')).toBeChecked();
    await delivery(dialog, 'Chat').focus();
    await page.keyboard.press('ArrowDown');
    await expect(delivery(dialog, 'Room')).toBeChecked();
    await expect(delivery(dialog, 'Room')).toBeFocused();
    const picker = dialog.getByRole('combobox', { name: 'Room' });
    await expect(picker.getByRole('option')).toHaveText(['Choose a room', ROOM]);
    await submit(dialog, 'Create').click();
    await expect(dialog.getByText('Choose a room.')).toBeVisible();
    await expect(picker).toHaveAttribute('aria-invalid', 'true');
    await picker.selectOption({ label: ROOM });
    await submit(dialog, 'Create').click();
    await expect(dialog).toHaveCount(0);
    await expect(rowOf(section, 'Room digest')).toContainText(`Results: room ${ROOM}`);
    await page.reload();
    await expect(rowOf(await openRoutines(page), 'Room digest')).toContainText(`room ${ROOM}`);
  });

  test('a room the server refuses is flagged on the picker', async ({ page, request }) => {
    await control(request, { rejectRoom: ROOM_ID });
    const section = await openAfterSignIn(page);
    const dialog = await openEdit(page, section, STANDUP);
    await delivery(dialog, 'Room').check();
    const picker = dialog.getByRole('combobox', { name: 'Room' });
    await picker.selectOption({ label: ROOM });
    await submit(dialog, 'Save').click();
    await expect(picker).toHaveAttribute('aria-invalid', 'true');
    await expect(picker).toHaveAccessibleDescription('The agent is not a member of this room.');
    await expect(dialog).toBeVisible();
    await expectNoSeriousViolations(page, '[role="dialog"]');
  });

  test('switches a routine to run history only', async ({ page }) => {
    const section = await openAfterSignIn(page);
    const dialog = await openEdit(page, section, STANDUP);
    await delivery(dialog, 'Run history only').check();
    await submit(dialog, 'Save').click();
    await expect(dialog).toHaveCount(0);
    await expect(rowOf(section, STANDUP)).toContainText('Results: run history only');
  });
}

const PHONE = { width: 390, height: 844 };

function mobileTests(): void {
  test('works as a full-screen sheet on a phone', async ({ page }) => {
    await page.setViewportSize(PHONE);
    await signIn(page);
    await page.locator('.chat-header-toggle').click();
    await page.getByRole('tab', { name: 'Routines' }).click();
    const section = page.getByRole('region', { name: 'Routines', exact: true });
    const dialog = await openNew(page, section);
    await dialog.getByLabel('Name').fill('On the go');
    await dialog.getByLabel('Prompt').fill('Check in.');
    await submit(dialog, 'Create').click();
    await expect(dialog).toHaveCount(0);
    await expect(rowOf(section, 'On the go')).toBeVisible();
  });
}

function a11yTests(): void {
  test('the dialog has no serious accessibility violations and traps Tab', async ({ page }) => {
    const section = await openAfterSignIn(page);
    const dialog = await openNew(page, section);
    await expectNoSeriousViolations(page, '[role="dialog"]');
    for (let i = 0; i < 30; i += 1) {
      await page.keyboard.press('Tab');
      const inside = await dialog.evaluate((node) => node.contains(document.activeElement));
      expect(inside).toBe(true);
    }
  });
}

test.describe('routine dialog (create)', createTests);
test.describe('routine dialog (presets)', presetTests);
test.describe('routine dialog (edit)', editTests);
test.describe('routine dialog (failures)', failureTests);
test.describe('routine dialog (delivery)', deliveryTests);
test.describe('routine dialog (mobile)', mobileTests);
test.describe('routine dialog (accessibility)', a11yTests);
