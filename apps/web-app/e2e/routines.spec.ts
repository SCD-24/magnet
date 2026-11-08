import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mockUrl } from './mock/http';
import { collectPageErrors, expectNoSeriousViolations, signIn } from './support/a11y';

const MOCK_URL = mockUrl();
const PANEL_NAME = '@triage-bot details';
const SIGN_IN_PROMPT = 'Sign in to talk to your agents';
const DAILY = 'Morning digest';
const WEEKDAYS = 'Standup prep';
const EVENT = 'Triage new PRs';
const PAUSED = 'Inbox sweep';
const DAILY_NEXT = 'Next Thu 5 Mar, 09:00 (Europe/London)';
const ROUTINE_COUNT = 4;
const AFTER_DELETE_COUNT = 3;
const FIRST_PAGE = 20;
const ALL_RUNS = 25;
const SKIPPED_RUN = 1;
const LINKED_RUN = 2;
const WEEKDAYS_RUNS = 2;
const CONFLICT_NOTE = 'This routine was changed elsewhere. Showing the latest.';

type FaultTarget = 'routines' | 'routine-patch' | 'routine-delete' | 'routine-runs';
type FaultMode = 'ok' | 'fail-once' | 'fail' | 'conflict' | 'unauthorized';

async function fault(
  request: APIRequestContext,
  target: FaultTarget,
  mode: FaultMode,
  ms?: number,
): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/fault`, { data: { target, mode, ms } });
  expect(response.ok()).toBe(true);
}

async function control(request: APIRequestContext, data: object): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/routines`, { data });
  expect(response.ok()).toBe(true);
}

/** Opens the agent panel Routines tab; returns the Routines section. */
async function openRoutines(page: Page): Promise<Locator> {
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel).toBeVisible();
  await panel.getByRole('tab', { name: 'Routines' }).click();
  const section = panel.getByRole('region', { name: 'Routines', exact: true });
  await expect(section).toBeVisible();
  return section;
}

async function openAfterSignIn(page: Page): Promise<Locator> {
  await signIn(page);
  return openRoutines(page);
}

function rowOf(section: Locator, name: string): Locator {
  return section.getByRole('listitem').filter({ hasText: name }).first();
}

function switchOf(section: Locator, name: string): Locator {
  return section.getByRole('switch', { name: `Enable ${name}` });
}

function deleteButton(scope: Locator): Locator {
  return scope.getByRole('button', { name: 'Delete', exact: true });
}

async function confirmDelete(row: Locator): Promise<void> {
  await deleteButton(row).click();
  await deleteButton(row.getByRole('group')).click();
}

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

async function expectScheduledRows(section: Locator): Promise<void> {
  const daily = rowOf(section, DAILY);
  await expect(daily).toContainText('Every day at 09:00');
  await expect(daily).toContainText(DAILY_NEXT);
  await expect(switchOf(section, DAILY)).toBeChecked();
  const weekdays = rowOf(section, WEEKDAYS);
  await expect(weekdays).toContainText('Weekdays at 08:30');
  await expect(weekdays).toContainText('Next Thu 5 Mar, 08:30 (America/New_York)');
}

async function expectOtherRows(section: Locator): Promise<void> {
  const event = rowOf(section, EVENT);
  await expect(event).toContainText('Runs on events');
  await expect(event).not.toContainText('Next');
  const paused = rowOf(section, PAUSED);
  await expect(paused).toContainText('Every 2 hours');
  await expect(paused).toContainText('Paused');
  await expect(switchOf(section, PAUSED)).not.toBeChecked();
}

async function expectTabPlacement(page: Page, section: Locator): Promise<void> {
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  expect(await panel.getByRole('tab').allTextContents()).toEqual([
    'Overview',
    'Routines',
    'Computer',
  ]);
  await expect(panel.getByRole('tab', { name: 'Routines' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(section.getByRole('heading', { name: 'Routines' })).toBeVisible();
  await panel.getByRole('tab', { name: 'Overview' }).click();
  await expect(panel.getByRole('region', { name: /Notifications/ })).toBeVisible();
  await panel.getByRole('tab', { name: 'Computer' }).click();
  await expect(panel.getByRole('region', { name: 'Computer', exact: true })).toBeVisible();
}

function listTests(): void {
  test('shows schedule text and the next run in the routine timezone', async ({ page }) => {
    const errors = collectPageErrors(page);
    const section = await openAfterSignIn(page);
    await expect(section.getByRole('heading', { name: 'Routines' })).toBeVisible();
    await expect(section.getByRole('listitem')).toHaveCount(ROUTINE_COUNT);
    await expectScheduledRows(section);
    await expectOtherRows(section);
    expect(errors).toEqual([]);
  });

  test('lives on the Routines tab between Overview and Computer', async ({ page }) => {
    await expectTabPlacement(page, await openAfterSignIn(page));
  });
}

async function pauseDaily(page: Page, section: Locator): Promise<void> {
  await switchOf(section, DAILY).click();
  await expect(switchOf(section, DAILY)).not.toBeChecked();
  await expect(rowOf(section, DAILY)).toContainText('Paused');
  await expect(rowOf(section, DAILY)).not.toContainText('Next');
  await expect(section.getByRole('status')).toHaveText(`${DAILY} paused`);
  await page.reload();
}

async function resumeDaily(page: Page): Promise<void> {
  const section = await openRoutines(page);
  await expect(switchOf(section, DAILY)).not.toBeChecked();
  await expect(rowOf(section, DAILY)).toContainText('Paused');
  await switchOf(section, DAILY).click();
  await expect(switchOf(section, DAILY)).toBeChecked();
  await expect(rowOf(section, DAILY)).toContainText(DAILY_NEXT);
  await expect(section.getByRole('status')).toHaveText(`${DAILY} resumed`);
  await page.reload();
}

function pauseResumeTests(): void {
  test('pauses and resumes through the switch and persists after reload', async ({ page }) => {
    const errors = collectPageErrors(page);
    await pauseDaily(page, await openAfterSignIn(page));
    await resumeDaily(page);
    const again = await openRoutines(page);
    await expect(switchOf(again, DAILY)).toBeChecked();
    await expect(rowOf(again, DAILY)).toContainText(DAILY_NEXT);
    expect(errors).toEqual([]);
  });

  test('toggles with the keyboard', async ({ page }) => {
    const section = await openAfterSignIn(page);
    const toggle = switchOf(section, PAUSED);
    await toggle.focus();
    await page.keyboard.press('Space');
    await expect(toggle).toBeChecked();
    await expect(rowOf(section, PAUSED)).toContainText('Next Wed 4 Mar, 10:00 (UTC)');
  });
}

function conflictTests(): void {
  test('a stale version shows an inline message and refetches the latest', async ({
    page,
    request,
  }) => {
    const section = await openAfterSignIn(page);
    await expect(switchOf(section, WEEKDAYS)).toBeChecked();
    await control(request, { external: { name: WEEKDAYS, enabled: false } });
    await switchOf(section, WEEKDAYS).click();
    await expect(rowOf(section, WEEKDAYS).getByRole('alert')).toHaveText(CONFLICT_NOTE);
    await expect(switchOf(section, WEEKDAYS)).not.toBeChecked();
    await expect(rowOf(section, WEEKDAYS)).toContainText('Paused');
    await expect(section.getByRole('status')).toHaveText(`${WEEKDAYS} was changed elsewhere.`);
    // The refetched version lets the next toggle through.
    await switchOf(section, WEEKDAYS).click();
    await expect(switchOf(section, WEEKDAYS)).toBeChecked();
  });
}

function serverConflictTests(): void {
  test('a conflict answered by the server reverts the switch with the same message', async ({
    page,
    request,
  }) => {
    const section = await openAfterSignIn(page);
    await fault(request, 'routine-patch', 'conflict');
    await switchOf(section, DAILY).click();
    await expect(rowOf(section, DAILY).getByRole('alert')).toHaveText(CONFLICT_NOTE);
    await expect(switchOf(section, DAILY)).toBeChecked();
  });
}

function failureTests(): void {
  test('a failed update reverts the switch and shows an error', async ({ page, request }) => {
    const section = await openAfterSignIn(page);
    await fault(request, 'routine-patch', 'fail-once');
    await switchOf(section, DAILY).click();
    const note = rowOf(section, DAILY).getByRole('alert');
    await expect(note).toHaveText(`Couldn't update ${DAILY}. Try again.`);
    await expect(switchOf(section, DAILY)).toBeChecked();
    await expect(rowOf(section, DAILY)).toContainText(DAILY_NEXT);
    await expect(section.getByRole('status')).toHaveText(`Couldn't update ${DAILY}.`);
    await switchOf(section, DAILY).click();
    await expect(switchOf(section, DAILY)).not.toBeChecked();
    await expect(note).toHaveCount(0);
  });
}

async function expectFirstPage(daily: Locator): Promise<Locator> {
  const runs = daily.locator('.routine-run');
  await expect(runs).toHaveCount(FIRST_PAGE);
  await expect(runs.nth(0)).toContainText('Running');
  await expect(runs.nth(SKIPPED_RUN)).toContainText('Skipped: previous run still going');
  const noLink = runs.nth(SKIPPED_RUN).getByRole('button', { name: 'Open conversation' });
  await expect(noLink).toHaveCount(0);
  await expect(runs.nth(LINKED_RUN)).toContainText('Completed');
  return runs;
}

function runHistoryTests(): void {
  test('expands, pages with Show more and links to the conversation', async ({ page }) => {
    const errors = collectPageErrors(page);
    const daily = rowOf(await openAfterSignIn(page), DAILY);
    const toggle = daily.getByRole('button', { name: 'Run history' });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const runs = await expectFirstPage(daily);
    await daily.getByRole('button', { name: 'Show more' }).click();
    await expect(runs).toHaveCount(ALL_RUNS);
    await expect(daily.getByRole('button', { name: 'Show more' })).toHaveCount(0);
    await expectFirstLink(runs);
    await toggle.click();
    await expect(runs.first()).toBeHidden();
    expect(errors).toEqual([]);
  });
}

async function expectFirstLink(runs: Locator): Promise<void> {
  await expect(runs.nth(0).getByRole('button', { name: 'Open conversation' })).toBeVisible();
}

function runHistoryLinkTests(): void {
  test('Open conversation navigates to the run thread', async ({ page }) => {
    const daily = rowOf(await openAfterSignIn(page), DAILY);
    await daily.getByRole('button', { name: 'Run history' }).click();
    const run = daily.locator('.routine-run').nth(LINKED_RUN);
    const loaded = page.waitForRequest(/\/v1\/threads\/thread-run-2\/events/);
    await run.getByRole('button', { name: 'Open conversation' }).click();
    await loaded;
  });
}

function runHistoryStateTests(): void {
  test('shows an empty message for a routine that never ran', async ({ page }) => {
    const paused = rowOf(await openAfterSignIn(page), PAUSED);
    await paused.getByRole('button', { name: 'Run history' }).click();
    await expect(paused.getByText('No runs yet.')).toBeVisible();
  });

  test('a failed history load can be retried', async ({ page, request }) => {
    const section = await openAfterSignIn(page);
    await fault(request, 'routine-runs', 'fail');
    const weekdays = rowOf(section, WEEKDAYS);
    await weekdays.getByRole('button', { name: 'Run history' }).click();
    await expect(weekdays.getByRole('alert')).toHaveText("Couldn't load runs.");
    await fault(request, 'routine-runs', 'ok');
    await weekdays.getByRole('button', { name: 'Retry' }).click();
    await expect(weekdays.locator('.routine-run')).toHaveCount(WEEKDAYS_RUNS);
    await expect(weekdays).toContainText('Failed');
  });
}

function deleteTests(): void {
  test('Cancel closes the confirm and returns focus to Delete', async ({ page }) => {
    const section = await openAfterSignIn(page);
    const row = rowOf(section, PAUSED);
    await deleteButton(row).click();
    const confirm = row.getByRole('group', { name: `Delete ${PAUSED}?` });
    const cancel = confirm.getByRole('button', { name: 'Cancel' });
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(confirm).toHaveCount(0);
    await expect(deleteButton(row)).toBeFocused();
    await expect(section.getByRole('listitem')).toHaveCount(ROUTINE_COUNT);
  });

  test('a failed delete keeps the row and shows an error', async ({ page, request }) => {
    const section = await openAfterSignIn(page);
    await fault(request, 'routine-delete', 'fail-once');
    const row = rowOf(section, PAUSED);
    await confirmDelete(row);
    await expect(row.getByRole('alert')).toHaveText(`Couldn't delete ${PAUSED}. Try again.`);
    await expect(row.getByRole('group')).toHaveCount(0);
    await expect(section.getByRole('listitem')).toHaveCount(ROUTINE_COUNT);
  });
}

function deleteSuccessTests(): void {
  test('confirming removes the row, moves focus to the heading and persists', async ({ page }) => {
    const errors = collectPageErrors(page);
    const section = await openAfterSignIn(page);
    await confirmDelete(rowOf(section, PAUSED));
    await expect(section.getByRole('listitem').filter({ hasText: PAUSED })).toHaveCount(0);
    await expect(section.getByRole('listitem')).toHaveCount(AFTER_DELETE_COUNT);
    await expect(section.getByRole('heading', { name: 'Routines' })).toBeFocused();
    await expect(section.getByRole('status')).toHaveText(`${PAUSED} deleted`);
    await page.reload();
    const reloaded = await openRoutines(page);
    await expect(reloaded.getByRole('listitem')).toHaveCount(AFTER_DELETE_COUNT);
    await expect(reloaded.getByText(PAUSED)).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

function loadStateTests(): void {
  test('shows the empty state with tool-aware guidance', async ({ page, request }) => {
    await control(request, { routines: 'empty' });
    const section = await openAfterSignIn(page);
    await expect(section.getByText('No routines yet.')).toBeVisible();
    await expect(section.getByText(/Use New routine, or turn on the switch above/)).toBeVisible();
    await expect(section.getByRole('list')).toHaveCount(0);
    await expect(section.getByRole('status')).toHaveText('No routines.');
    await section.getByRole('switch', { name: /manage its routines/ }).click();
    await expect(section.getByText(/Ask this agent in chat .* or use New routine\./)).toBeVisible();
  });

  test('shows a loading state while the list loads', async ({ page }) => {
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/v1\/agents\/[^/]+\/routines(\?|$)/, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      await released;
      return route.fallback();
    });
    const section = await openAfterSignIn(page);
    await expect(section.getByText('Loading routines…')).toBeVisible();
    await expect(section.getByRole('listitem')).toHaveCount(0);
    release();
    await expect(section.getByRole('listitem')).toHaveCount(ROUTINE_COUNT);
    await expect(section.getByText('Loading routines…')).toHaveCount(0);
  });
}

function errorStateTests(): void {
  test('shows an error with Retry when the list fails to load', async ({ page, request }) => {
    await fault(request, 'routines', 'fail');
    const section = await openAfterSignIn(page);
    await expect(section.getByRole('alert')).toHaveText("Couldn't load routines.");
    await fault(request, 'routines', 'ok');
    await section.getByRole('button', { name: 'Retry' }).click();
    await expect(section.getByRole('listitem')).toHaveCount(ROUTINE_COUNT);
    await expect(section.getByRole('alert')).toHaveCount(0);
  });

  test('a 401 ends the session', async ({ page, request }) => {
    await fault(request, 'routines', 'unauthorized');
    await signIn(page);
    await page.locator('.chat-header-toggle').click();
    await expect(page.getByText(SIGN_IN_PROMPT)).toBeVisible();
  });

  test('has no serious accessibility violations', async ({ page }) => {
    const section = await openAfterSignIn(page);
    await expect(section.getByRole('listitem')).toHaveCount(ROUTINE_COUNT);
    await expectNoSeriousViolations(page, 'aside.agent-panel');
  });
}

test.describe('routines (list)', listTests);
test.describe('routines (pause and resume)', pauseResumeTests);
test.describe('routines (stale version)', conflictTests);
test.describe('routines (server conflict)', serverConflictTests);
test.describe('routines (failed update)', failureTests);
test.describe('routines (run history)', runHistoryTests);
test.describe('routines (run history link)', runHistoryLinkTests);
test.describe('routines (run history states)', runHistoryStateTests);
test.describe('routines (delete)', deleteTests);
test.describe('routines (delete success)', deleteSuccessTests);
test.describe('routines (load states)', loadStateTests);
test.describe('routines (error states)', errorStateTests);
