import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { MOCK_URL } from './support/visual';
import { AGENT_A_ID, AGENT_B_ID, AGENT_C_ID } from './mock/ids';
import { ACCESS_TOKEN } from './mock/oidc';
import {
  expectNoSeriousViolations,
  resubscribed,
  signInWithStream,
  type PushEvent,
} from './support/a11y';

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
  await resubscribed(page, async () => {
    await roomRow(page, title).click();
    await expect(page.getByRole('region', { name: `Room ${title}` })).toBeVisible();
  });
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
  await expect(page.getByRole('heading', { name: 'Launch plan', exact: true })).toBeVisible();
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

const CORRELATION = 'e2e-correlation';
/** The real hop_limit pause copy; the fan-out zero-count and the pause positives share it. */
const PAUSE_NOTE = /Paused after \d+ agent-to-agent replies so they don't loop\./;

async function seedThreeAgents(request: APIRequestContext): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'three' } });
  expect(response.ok()).toBe(true);
}

async function wake(push: PushEvent, task: string, agent: string): Promise<void> {
  await push({
    id: `e2e-created-${task}`,
    type: 'task.created',
    payload: { taskId: task, threadId: LAUNCH_ID, ownerAgentId: agent, correlationId: CORRELATION },
  });
}

async function reply(push: PushEvent, task: string, agent: string, text: string): Promise<void> {
  await push({
    id: `e2e-reply-${task}`,
    type: 'agent.reply',
    payload: { taskId: task, threadId: LAUNCH_ID, agentId: agent, text },
  });
}

test('a fan-out to two agents has both reply with no pause note and no No response card', async ({
  page,
  request,
}) => {
  await seedThreeAgents(request);
  const push = await openRoom(page, 'Launch plan');
  await wake(push, 'e2e-fan-b', AGENT_B_ID);
  await wake(push, 'e2e-fan-c', AGENT_C_ID);
  await reply(push, 'e2e-fan-b', AGENT_B_ID, 'b answers');
  await reply(push, 'e2e-fan-c', AGENT_C_ID, 'c answers');
  await expect(page.getByText('b answers')).toBeVisible();
  await expect(page.getByText('c answers')).toBeVisible();
  await expect(page.getByText(PAUSE_NOTE)).toHaveCount(0);
  await expect(page.getByText(/No response from/)).toHaveCount(0);
  await expect(page.getByRole('img', { name: /is thinking…/ })).toHaveCount(0);
});

const hopDropped = (id: string) => ({
  id,
  type: 'agent.message.dropped',
  payload: {
    reason: 'hop_limit',
    threadId: LAUNCH_ID,
    correlationId: CORRELATION,
    recipientAgentId: AGENT_C_ID,
    limit: 3,
  },
});

test('a held agent that still has a running task keeps its thinking indicator under one pause note', async ({
  page,
  request,
}) => {
  await seedThreeAgents(request);
  const push = await openRoom(page, 'Launch plan');
  await wake(push, 'e2e-running-c', AGENT_C_ID);
  await push(hopDropped('e2e-running-dropped-1'));
  await push(hopDropped('e2e-running-dropped-2'));
  const note = page.getByRole('listitem').filter({ hasText: PAUSE_NOTE });
  await expect(note).toHaveCount(1);
  await expect(page.getByRole('img', { name: '@qa-bot is thinking…' })).toBeVisible();
  await expect(page.getByText(/No response from/)).toHaveCount(0);
});

test('a visible @mention handoff chain shows each hop in order, then the exact pause copy', async ({
  page,
  request,
}) => {
  await seedThreeAgents(request);
  const push = await openRoom(page, 'Launch plan');
  const room = page.getByRole('region', { name: 'Room Launch plan' });
  const hop0 = 'S5 lead hands off to second and qa';
  const hop1b = 'S5 second hands off to qa';
  const hop1c = 'S5 qa hands off to second';
  const hop2b = 'S5 second answers last';
  const hop2c = 'S5 qa answers last';
  await wake(push, 'e2e-s5-lead', AGENT_A_ID);
  await reply(push, 'e2e-s5-lead', AGENT_A_ID, `${hop0} @second-bot @qa-bot`);
  // Hop 1: both mentioned agents are woken and answer, each handing on to the other.
  await wake(push, 'e2e-s5-b1', AGENT_B_ID);
  await wake(push, 'e2e-s5-c1', AGENT_C_ID);
  await reply(push, 'e2e-s5-b1', AGENT_B_ID, `${hop1b} @qa-bot`);
  await reply(push, 'e2e-s5-c1', AGENT_C_ID, `${hop1c} @second-bot`);
  // Hop 2: each handed-to agent answers once more.
  await wake(push, 'e2e-s5-c2', AGENT_C_ID);
  await wake(push, 'e2e-s5-b2', AGENT_B_ID);
  await reply(push, 'e2e-s5-c2', AGENT_C_ID, hop2c);
  await reply(push, 'e2e-s5-b2', AGENT_B_ID, hop2b);
  for (const text of [hop0, hop1b, hop1c, hop2b, hop2c]) await expect(room).toContainText(text);
  const shown = await room.innerText();
  const at = (text: string) => shown.indexOf(text);
  expect(at(hop0)).toBeLessThan(Math.min(at(hop1b), at(hop1c)));
  expect(Math.max(at(hop1b), at(hop1c))).toBeLessThan(Math.min(at(hop2b), at(hop2c)));
  await expect(page.getByText(PAUSE_NOTE)).toHaveCount(0);
  await expect(page.getByText(/No response from/)).toHaveCount(0);
  // The server then holds the next handoff: one exact pause note naming who waits.
  await push(hopDropped('e2e-s5-dropped'));
  const note = page.getByRole('listitem').filter({ hasText: PAUSE_NOTE });
  await expect(note).toHaveCount(1);
  await expect(note).toHaveText(
    "Paused after 3 agent-to-agent replies so they don't loop. @qa-bot is waiting. Reply to continue.",
  );
  await expect(page.getByText(/No response from/)).toHaveCount(0);
});

/** Seeds one event into a room thread's history, as the Platform would have recorded it. */
async function seedRoomEvent(request: APIRequestContext, event: object): Promise<void> {
  const response = await request.post(`${MOCK_URL}/v1/__mock/rooms/${LAUNCH_ID}/events`, {
    data: { event },
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
  });
  expect(response.ok()).toBe(true);
}

test('Continue resumes a hop-limit pause and it stays resumed after a reload', async ({
  page,
  request,
}) => {
  await seedThreeAgents(request);
  await seedRoomEvent(request, hopDropped('e2e-resume-dropped'));
  await openRoom(page, 'Launch plan');
  const room = page.getByRole('region', { name: 'Room Launch plan' });
  await expect(room.getByRole('listitem').filter({ hasText: PAUSE_NOTE })).toHaveCount(1);
  const button = room.getByRole('button', { name: 'Continue' });
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(room.getByText('Resumed', { exact: true })).toBeVisible();
  await expect(button).toHaveCount(0);
  // @qa-bot is not a member of the seeded room, so the resume skipped it.
  await expect(room.getByText('@qa-bot left the room and was skipped.')).toBeVisible();
  await page.reload();
  await roomRow(page, 'Launch plan').click();
  await expect(room.getByText('Resumed', { exact: true })).toBeVisible();
  await expect(room.getByRole('button', { name: 'Continue' })).toHaveCount(0);
  await expect(room.getByText('@qa-bot left the room and was skipped.')).toBeVisible();
});

for (const scheme of ['light', 'dark'] as const) {
  test(`a hop-limited chain pauses once and holds the last agent (${scheme})`, async ({
    page,
    request,
  }) => {
    await seedThreeAgents(request);
    await page.emulateMedia({ colorScheme: scheme });
    const push = await openRoom(page, 'Launch plan');
    await wake(push, 'e2e-chain-a', AGENT_A_ID);
    await wake(push, 'e2e-chain-b', AGENT_B_ID);
    await reply(push, 'e2e-chain-a', AGENT_A_ID, 'hop one');
    await reply(push, 'e2e-chain-b', AGENT_B_ID, 'hop two');
    // A held wake creates no task: the server records the drop only.
    await push(hopDropped('e2e-dropped-1'));
    await push(hopDropped('e2e-dropped-2'));
    const note = page.getByRole('listitem').filter({ hasText: PAUSE_NOTE });
    await expect(note).toHaveCount(1);
    await expect(note).toHaveText(
      "Paused after 3 agent-to-agent replies so they don't loop. @qa-bot is waiting. Reply to continue.",
    );
    await expect(page.getByRole('img', { name: '@qa-bot is thinking…' })).toHaveCount(0);
    await expect(page.getByText(/No response from/)).toHaveCount(0);
    await expectNoSeriousViolations(page, '.chat');
  });
}

test('creates a room from the dialog and opens it', async ({ page }) => {
  await signInWithStream(page);
  await page.getByRole('button', { name: 'New room' }).click();
  const dialog = page.getByRole('dialog', { name: 'New room' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Create room' })).toBeDisabled();
  await dialog.getByLabel('Title').fill('Sprint sync');
  await dialog.getByRole('checkbox', { name: '@triage-bot' }).check();
  await dialog.getByRole('checkbox', { name: '@second-bot' }).check();
  await expect(dialog.getByLabel('Lead', { exact: true })).toHaveValue(AGENT_A_ID);
  await dialog.getByLabel('Lead', { exact: true }).selectOption({ label: '@second-bot' });
  await dialog.getByRole('button', { name: 'Create room' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Sprint sync', exact: true })).toBeVisible();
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
