import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { MOCK_URL } from './support/visual';
import { ACCESS_TOKEN } from './mock/oidc';
import { expectNoSeriousViolations, signInWithStream, type PushEvent } from './support/a11y';

const LAUNCH_ID = 'e2e-room-launch';
const SECOND_AGENT_ID = 'agent-2';
const NARROW = { width: 390, height: 844 };

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  const seeded = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'three' } });
  expect(seeded.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

async function fault(request: APIRequestContext, mode: string): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/fault`, {
    data: { target: 'room-member', mode },
  });
  expect(response.ok()).toBe(true);
}

async function openRoom(page: Page, title: string): Promise<PushEvent> {
  const push = await signInWithStream(page);
  await page
    .getByRole('list', { name: 'Rooms' })
    .getByRole('button', { name: new RegExp(title) })
    .click();
  await expect(page.getByRole('region', { name: `Room ${title}` })).toBeVisible();
  return push;
}

function popover(page: Page) {
  return page.getByRole('dialog', { name: 'Room members' });
}

async function openMembers(page: Page) {
  await page.getByRole('button', { name: /^Members, \d/ }).click();
  await expect(popover(page)).toBeVisible();
  return popover(page);
}

test('lists members with titles, the lead and a working status', async ({ page }) => {
  const push = await openRoom(page, 'Launch plan');
  await push({
    id: 'e2e-owner-created',
    type: 'task.created',
    payload: { threadId: LAUNCH_ID, taskId: 'task-w', ownerAgentId: SECOND_AGENT_ID },
  });
  await expect(page.getByRole('button', { name: 'Members, 2, 1 working' })).toBeVisible();
  const dialog = await openMembers(page);
  const rows = dialog.getByRole('list', { name: 'Members' }).getByRole('listitem');
  await expect(rows).toHaveCount(2);
  await expect(dialog.getByRole('button', { name: /@triage-bot.*Lead/ })).toBeVisible();
  await expect(dialog.getByRole('button', { name: /@second-bot.*Working/ })).toBeVisible();
  await expect(dialog.getByText('Members · 2 of 8')).toBeVisible();
});

test('adds an agent, makes it lead and removes it', async ({ page }) => {
  await openRoom(page, 'Launch plan');
  const dialog = await openMembers(page);
  await dialog.getByRole('button', { name: '+ Add agents' }).click();
  await dialog.getByRole('checkbox', { name: /@qa-bot/ }).check();
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  const rows = dialog.getByRole('list', { name: 'Members' }).getByRole('listitem');
  await expect(rows).toHaveCount(3);
  await dialog.getByRole('button', { name: 'More for @qa-bot' }).click();
  await page.getByRole('menuitem', { name: 'Make lead' }).click();
  await expect(dialog.getByRole('button', { name: /@qa-bot.*Lead/ })).toBeVisible();
  await dialog.getByRole('button', { name: 'More for @triage-bot' }).click();
  await page.getByRole('menuitem', { name: 'Remove from room' }).click();
  await expect(rows).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Members, 2' })).toBeVisible();
});

test('the header names the lead of a multi-agent room and none in a one-agent room', async ({
  page,
}) => {
  await openRoom(page, 'Launch plan');
  const lead = page.locator('.room-header-lead');
  await expect(lead.getByText('@triage-bot, lead')).toBeAttached();
  await expect(lead.getByText('+1 agent', { exact: true })).toBeVisible();
  await expect(lead.getByText('Lead', { exact: true })).toBeVisible();
  const dialog = await openMembers(page);
  await dialog.getByRole('button', { name: 'More for @second-bot' }).click();
  await page.getByRole('menuitem', { name: 'Remove from room' }).click();
  await expect(page.getByRole('button', { name: 'Members, 1' })).toBeVisible();
  await expect(lead).toHaveCount(0);
});

test('removing the lead promotes the earliest-joined agent and notes it', async ({ page }) => {
  await openRoom(page, 'Launch plan');
  const dialog = await openMembers(page);
  await dialog.getByRole('button', { name: '+ Add agents' }).click();
  await dialog.getByRole('checkbox', { name: /@qa-bot/ }).check();
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await dialog.getByRole('button', { name: 'More for @triage-bot' }).click();
  await page.getByRole('menuitem', { name: 'Remove from room' }).click();
  await expect(dialog.getByRole('button', { name: /@second-bot.*Lead/ })).toBeVisible();
  await expect(page.locator('.room-header-lead').getByText('@second-bot, lead')).toBeAttached();
  await page.reload();
  await page
    .getByRole('list', { name: 'Rooms' })
    .getByRole('button', { name: /Launch plan/ })
    .click();
  await expect(page.getByText('@second-bot is now the lead')).toBeVisible();
});

test('a failed save offers Retry', async ({ page, request }) => {
  await openRoom(page, 'Launch plan');
  const dialog = await openMembers(page);
  await fault(request, 'fail-once');
  await dialog.getByRole('button', { name: 'More for @second-bot' }).click();
  await page.getByRole('menuitem', { name: 'Wake on every message' }).click();
  await expect(dialog.getByText("Couldn't save. Try again.")).toBeVisible();
  await dialog.getByRole('button', { name: 'Retry' }).click();
  await expect(dialog.getByText("Couldn't save. Try again.")).toHaveCount(0);
  await expect(dialog.getByText(/Every message/)).toHaveCount(0);
});

test('a 2+ agent room offers Make lead but never Clear lead', async ({ page }) => {
  await openRoom(page, 'Launch plan');
  const dialog = await openMembers(page);
  await dialog.getByRole('button', { name: 'More for @triage-bot' }).click();
  await expect(page.getByRole('menuitem', { name: 'Wake on every message' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Clear lead' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await dialog.getByRole('button', { name: 'More for @second-bot' }).click();
  await expect(page.getByRole('menuitem', { name: 'Make lead' })).toBeVisible();
});

test('an old 2+ agent room without a lead asks for one until it is picked', async ({
  page,
  request,
}) => {
  const headers = { Authorization: `Bearer ${ACCESS_TOKEN}` };
  expect((await request.post(`${MOCK_URL}/v1/__mock/rooms/leadless`, { headers })).ok()).toBe(true);
  await openRoom(page, 'Design review');
  const prompt = page.getByRole('region', { name: 'Pick a lead' });
  await expect(prompt).toBeVisible();
  await expectNoSeriousViolations(page, '.chat');
  await prompt.getByRole('button', { name: 'Make @second-bot lead' }).click();
  await expect(prompt).toHaveCount(0);
  const dialog = await openMembers(page);
  await expect(dialog.getByRole('button', { name: /@second-bot.*Lead/ })).toBeVisible();
});

test('adding a second agent to a leadless room shows the lead the Platform chose', async ({
  page,
  request,
}) => {
  const headers = { Authorization: `Bearer ${ACCESS_TOKEN}` };
  const data = { expected_version: 2, archived: false };
  const reopened = await request.patch(`${MOCK_URL}/v1/rooms/e2e-room-retro`, { headers, data });
  expect(reopened.ok()).toBe(true);
  await openRoom(page, 'Old retro');
  const dialog = await openMembers(page);
  await dialog.getByRole('button', { name: '+ Add agents' }).click();
  await dialog.getByRole('checkbox', { name: /@qa-bot/ }).check();
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByRole('button', { name: /@triage-bot.*Lead/ })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Pick a lead' })).toHaveCount(0);
});

test('a room with a lead shows no Pick a lead prompt', async ({ page }) => {
  await openRoom(page, 'Launch plan');
  await expect(page.getByRole('region', { name: 'Pick a lead' })).toHaveCount(0);
});

test('Escape closes the popover and returns focus to the trigger', async ({ page }) => {
  await openRoom(page, 'Launch plan');
  await openMembers(page);
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Members, \d/ })).toBeFocused();
});

test('an archived room lists members read-only', async ({ page }) => {
  await openRoom(page, 'Old retro');
  const dialog = await openMembers(page);
  await expect(dialog.getByText(/Archived · read-only/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: '+ Add agents' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: /^More for/ })).toHaveCount(0);
});

test('room members pass axe and fit a narrow viewport as a sheet', async ({ page }) => {
  await openRoom(page, 'Launch plan');
  const dialog = await openMembers(page);
  await expectNoSeriousViolations(page, '.chat');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.setViewportSize(NARROW);
  await openMembers(page);
  await expect(page.getByRole('button', { name: 'Close' })).toBeVisible();
  const overflow = await page.evaluate(() => {
    const el = document.scrollingElement;
    return el ? el.scrollWidth - el.clientWidth : 0;
  });
  expect(overflow).toBeLessThanOrEqual(0);
  await expectNoSeriousViolations(page, '.chat');
});
