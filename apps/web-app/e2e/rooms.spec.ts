import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { AGENT_A_ID } from './mock/ids';
import { expectNoSeriousViolations, signInWithStream, type PushEvent } from './support/a11y';

const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
const LAUNCH_ID = 'e2e-room-launch';
const MEMBER_COUNT = 2;
const NARROW = { width: 390, height: 844 };

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  await seedTwoAgents(request);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

async function seedTwoAgents(request: APIRequestContext): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
  expect(response.ok()).toBe(true);
}

function roomRow(page: Page, title: string) {
  return page.getByRole('list', { name: 'Rooms' }).getByRole('button', { name: new RegExp(title) });
}

async function openRoom(page: Page, title: string): Promise<PushEvent> {
  const push = await signInWithStream(page);
  await roomRow(page, title).click();
  await expect(page.getByRole('region', { name: `Room ${title}` })).toBeVisible();
  return push;
}

async function openMembers(page: Page, count: number) {
  await page.getByRole('button', { name: new RegExp(`^Members, ${String(count)}`) }).click();
  return page.getByRole('dialog', { name: 'Room members' }).getByRole('list', { name: 'Members' });
}

test('lists rooms in the rail and opens one with its header', async ({ page }) => {
  await signInWithStream(page);
  await expect(page.getByText('ROOMS', { exact: true })).toBeVisible();
  await expect(roomRow(page, 'Launch plan')).toBeVisible();
  await expect(roomRow(page, 'Old retro')).toContainText('Archived');
  await roomRow(page, 'Launch plan').click();
  await expect(roomRow(page, 'Launch plan')).toHaveAttribute('aria-current', 'true');
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: `Members, ${String(MEMBER_COUNT)}` }),
  ).toBeVisible();
  const members = await openMembers(page, MEMBER_COUNT);
  await expect(members.getByRole('listitem')).toHaveCount(MEMBER_COUNT);
  await expect(members.getByRole('button', { name: /@triage-bot.*Lead/ })).toBeVisible();
});

test('autocompletes member mentions with the keyboard', async ({ page }) => {
  await openRoom(page, 'Launch plan');
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.focus();
  await box.pressSequentially('hi @sec');
  await expect(page.getByRole('listbox', { name: 'Mention a member' })).toBeVisible();
  await expect(page.getByRole('option')).toHaveCount(1);
  await expect(page.getByRole('option')).toHaveText('@second-bot');
  await page.keyboard.press('Enter');
  await expect(box).toHaveValue('hi @second-bot ');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(page.getByText('hi @second-bot')).toBeVisible();
});

test('renders room notes for capped wakes and ignored mentions', async ({ page }) => {
  const push = await openRoom(page, 'Launch plan');
  await push({
    id: 'e2e-room-capped',
    type: 'room.wake_capped',
    payload: { roomId: LAUNCH_ID, droppedAgentIds: ['agent-2'], limit: 1 },
  });
  await expect(page.getByText(/Only 1 agents are woken per message/)).toContainText('@second-bot');
  await push({
    id: 'e2e-room-ignored',
    type: 'room.mention_ignored',
    payload: { roomId: LAUNCH_ID, handle: 'ghost', agentId: 'agent-ghost' },
  });
  await expect(page.getByText('@ghost is not in this room')).toBeVisible();
});

test('shows a placeholder per woken agent and replaces each on its own reply', async ({ page }) => {
  const push = await openRoom(page, 'Launch plan');
  for (const [task, agent] of [
    ['e2e-task-1', AGENT_A_ID],
    ['e2e-task-2', 'agent-2'],
  ]) {
    await push({
      id: `e2e-created-${task}`,
      type: 'task.created',
      payload: { taskId: task, threadId: LAUNCH_ID, ownerAgentId: agent },
    });
  }
  await expect(page.getByRole('img', { name: '@triage-bot is thinking…' })).toBeVisible();
  await expect(page.getByRole('img', { name: '@second-bot is thinking…' })).toBeVisible();
  await push({
    id: 'e2e-reply-2',
    type: 'agent.reply',
    payload: { taskId: 'e2e-task-2', threadId: LAUNCH_ID, agentId: 'agent-2', text: 'second here' },
  });
  await expect(page.getByText('second here')).toBeVisible();
  await expect(page.getByRole('img', { name: '@second-bot is thinking…' })).toHaveCount(0);
  await expect(page.getByRole('img', { name: '@triage-bot is thinking…' })).toBeVisible();
});

test('creates a room from the dialog and opens it', async ({ page }) => {
  await signInWithStream(page);
  await page.getByRole('button', { name: 'New room' }).click();
  const dialog = page.getByRole('dialog', { name: 'New room' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Create room' })).toBeDisabled();
  await dialog.getByLabel('Title').fill('Sprint sync');
  await dialog.getByRole('checkbox', { name: '@triage-bot' }).check();
  await dialog.getByRole('checkbox', { name: '@second-bot' }).check();
  await dialog.getByLabel('Lead (optional)').selectOption({ label: '@second-bot' });
  await dialog.getByRole('button', { name: 'Create room' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Sprint sync' })).toBeVisible();
  await expect(roomRow(page, 'Sprint sync')).toHaveAttribute('aria-current', 'true');
  const members = await openMembers(page, 2);
  await expect(members.getByRole('button', { name: /@second-bot.*Lead/ })).toBeVisible();
});

test('an archived room is read-only and can be unarchived from the rail menu', async ({ page }) => {
  await openRoom(page, 'Old retro');
  await expect(page.locator('.room-badge')).toHaveText('Archived');
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeDisabled();
  await roomRow(page, 'Old retro').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Unarchive room' }).click();
  await expect(roomRow(page, 'Old retro')).not.toContainText('Archived');
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeEnabled();
});

test('an archived room is permanently deleted after typing its name', async ({ page }) => {
  await signInWithStream(page);
  await roomRow(page, 'Launch plan').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Delete room…' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await page.keyboard.press('Escape');
  await roomRow(page, 'Old retro').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete room…' }).click();
  const confirm = page.getByRole('button', { name: 'Delete room', exact: true });
  await expect(confirm).toBeDisabled();
  await page.getByLabel(/Type/).fill('Old retro');
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(roomRow(page, 'Old retro')).toHaveCount(0);
  await page.reload();
  await expect(roomRow(page, 'Launch plan')).toBeVisible();
  await expect(roomRow(page, 'Old retro')).toHaveCount(0);
});

test('rooms are keyboard reachable and pass axe', async ({ page }) => {
  await signInWithStream(page);
  await roomRow(page, 'Launch plan').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'Room Launch plan' })).toBeVisible();
  await expectNoSeriousViolations(page, '.chat');
  await page.getByRole('button', { name: 'New room' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'New room' });
  await expect(dialog.getByLabel('Title')).toBeFocused();
  await expectNoSeriousViolations(page, '[role="dialog"]');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('fits a narrow viewport and opens rooms from the drawer', async ({ page }) => {
  await page.setViewportSize(NARROW);
  await signInWithStream(page);
  await page.getByRole('button', { name: 'Open agent list' }).click();
  await roomRow(page, 'Launch plan').click();
  await expect(page.getByRole('region', { name: 'Room Launch plan' })).toBeVisible();
  const overflow = await page.evaluate(() => {
    const el = document.scrollingElement;
    return el ? el.scrollWidth - el.clientWidth : 0;
  });
  expect(overflow).toBeLessThanOrEqual(0);
  await expectNoSeriousViolations(page, '.chat');
});
