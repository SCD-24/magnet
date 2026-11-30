import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { MOCK_URL } from './support/visual';
import { AGENT_B_ID } from './mock/ids';
import { ACCESS_TOKEN } from './mock/oidc';
import { expectNoSeriousViolations, resubscribed, signInWithStream } from './support/a11y';

const LAUNCH_ID = 'e2e-room-launch';
const PAUSED_NOTE =
  'Room paused. Running work finishes and may still ask for approval; new messages wait until /resume.';

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  const seeded = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
  expect(seeded.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

async function openLaunchRoom(page: Page) {
  const push = await signInWithStream(page);
  const row = page
    .getByRole('list', { name: 'Rooms' })
    .getByRole('button', { name: /Launch plan/ });
  await resubscribed(page, async () => {
    await row.click();
    await expect(page.getByRole('region', { name: 'Room Launch plan' })).toBeVisible();
  });
  return push;
}

/** Records an event in the room thread's history, as the Platform would have. */
async function seedRoomEvent(request: APIRequestContext, event: object): Promise<void> {
  const response = await request.post(`${MOCK_URL}/v1/__mock/rooms/${LAUNCH_ID}/events`, {
    data: { event },
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
  });
  expect(response.ok()).toBe(true);
}

/** Types a composer line and sends it; the trailing space closes the command and mention popups. */
async function sendLine(page: Page, text: string): Promise<void> {
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill(`${text} `);
  await box.press('Enter');
}

/** Runs /pause, confirms it with the keyboard and answers the pause id the Platform returned. */
async function pauseRoom(page: Page): Promise<string> {
  await sendLine(page, '/pause');
  const card = page.getByRole('group', { name: 'Pause Launch plan?' });
  await expect(card).toContainText(
    'Running work finishes and may still ask for approval; new messages wait until /resume',
  );
  const answered = page.waitForResponse((r) => r.url().endsWith(`/rooms/${LAUNCH_ID}/pauses`));
  await card.getByRole('button', { name: 'Pause room' }).focus();
  await page.keyboard.press('Enter');
  const body = (await (await answered).json()) as { pause: { correlationId: string } };
  await expect(page.getByRole('group', { name: 'Room paused' })).toBeVisible();
  return body.pause.correlationId;
}

test('/pause holds a message until /resume, then the agent answers it', async ({
  page,
  request,
}) => {
  const push = await openLaunchRoom(page);
  const room = page.getByRole('region', { name: 'Room Launch plan' });
  const pauseId = await pauseRoom(page);
  const ids = { roomId: LAUNCH_ID, threadId: LAUNCH_ID, correlationId: pauseId };
  push({ id: pauseId, type: 'room.paused', payload: { ...ids, source: 'user' } });
  const note = room.getByRole('listitem').filter({ hasText: PAUSED_NOTE });
  await expect(note).toHaveText(PAUSED_NOTE);
  await sendLine(page, '/pause');
  await expect(page.getByRole('group', { name: 'This room is already paused' })).toBeVisible();
  // The message is recorded, but the paused room wakes nobody: the runtime holds the wake.
  const text = 'please review @second-bot';
  await sendLine(page, text);
  push({ id: 'e2e-held-msg', type: 'message.received', payload: { threadId: LAUNCH_ID, text } });
  const held = { roomId: LAUNCH_ID, pauseId, sourceEventId: 'e2e-held-msg', agentId: AGENT_B_ID };
  const wakeHeld = { id: 'e2e-wake-held', type: 'room.wake_held', payload: held };
  await seedRoomEvent(request, wakeHeld);
  push(wakeHeld);
  await expect(note).toHaveText(`${PAUSED_NOTE} @second-bot is waiting.`);
  await expect(room.getByRole('button', { name: 'Continue' })).toBeVisible();
  await expect(page.getByRole('img', { name: /is thinking…/ })).toHaveCount(0);
  await expect(page.getByText('Members are working…')).toHaveCount(0);
  await expectNoSeriousViolations(page, '.chat');
  await sendLine(page, '/resume');
  await expect(page.getByRole('group', { name: 'Room resumed' })).toBeVisible();
  const resumed = { ...ids, resumedAgentIds: [AGENT_B_ID], skippedAgentIds: [] };
  push({ id: 'e2e-pause-resumed', type: 'room.pause_resumed', payload: resumed });
  await expect(room.getByText('Resumed', { exact: true })).toBeVisible();
  await expect(room.getByRole('button', { name: 'Continue' })).toHaveCount(0);
  // The replay wakes the held agent: it works, then answers the held message.
  const task = { taskId: 'e2e-replay', threadId: LAUNCH_ID };
  push({
    id: 'e2e-replay-created',
    type: 'task.created',
    payload: { ...task, ownerAgentId: AGENT_B_ID },
  });
  await expect(page.getByRole('img', { name: '@second-bot is thinking…' })).toBeVisible();
  const answer = 'reviewed while you waited';
  push({
    id: 'e2e-replay-reply',
    type: 'agent.reply',
    payload: { ...task, agentId: AGENT_B_ID, text: answer },
  });
  await expect(room.getByText(answer)).toBeVisible();
  await expect(page.getByRole('img', { name: /is thinking…/ })).toHaveCount(0);
});
