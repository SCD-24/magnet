import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { signInWithStream } from './support/a11y';
import { open, start } from './support/pending';
import { AGENT_A_ID } from './mock/ids';
import { ACCESS_TOKEN } from './mock/oidc';
import { MOCK_URL } from './support/visual';

const NEW_HANDLE = 'reviewer-bot';
const NUDGE = { name: 'Add a teammate' };

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  const seeded = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'one' } });
  expect(seeded.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

async function seedRoute(request: APIRequestContext, name: 'solo' | 'clear'): Promise<void> {
  const headers = { Authorization: `Bearer ${ACCESS_TOKEN}` };
  const response = await request.post(`${MOCK_URL}/v1/__mock/rooms/${name}`, { headers });
  expect(response.ok()).toBe(true);
}

function modal(page: Page) {
  return page.getByRole('dialog', { name: 'New agent' });
}

test('New agent in a one-member room adds the agent to that room and stays in it', async ({
  page,
  request,
}) => {
  await seedRoute(request, 'solo');
  await signInWithStream(page);
  await page.getByRole('list', { name: 'Rooms' }).getByRole('button', { name: /Solo/ }).click();
  const room = page.getByRole('region', { name: 'Room Solo' });
  await expect(room).toBeVisible();
  await expect(room.getByText('The new agent joins this room.')).toBeVisible();
  await room.getByRole('button', { name: 'New agent' }).click();
  await modal(page).getByRole('radio', { name: /Dev/ }).click();
  await modal(page).getByLabel('Handle').fill(NEW_HANDLE);
  await modal(page).getByRole('button', { name: 'Create' }).click();
  await expect(modal(page)).toHaveCount(0);
  await expect(room).toBeVisible();
  await expect(page.getByRole('button', { name: /^Members, 2/ })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeFocused();
});

test('the Add a teammate card shows after the first reply and Not now keeps it away', async ({
  page,
}) => {
  const app = await open(page);
  await start(page, app);
  await expect(page.getByRole('region', NUDGE)).toHaveCount(0);
  app.push({
    id: 'nudge-created',
    type: 'task.created',
    payload: { threadId: app.threadId(), taskId: 'task-n', ownerAgentId: AGENT_A_ID },
  });
  app.push({
    id: 'nudge-reply',
    type: 'agent.reply',
    payload: { threadId: app.threadId(), text: 'Done.', agentId: AGENT_A_ID, taskId: 'task-n' },
  });
  app.push({
    id: 'nudge-done',
    type: 'task.completed',
    payload: { threadId: app.threadId(), taskId: 'task-n' },
  });
  const card = page.getByRole('region', NUDGE);
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Not now' }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeFocused();
  const stored = await page.evaluate(() =>
    Object.entries(window.localStorage).filter(([key]) => key.startsWith('magnet.nudge.teammate.')),
  );
  expect(stored.map(([, value]) => value)).toEqual(['dismissed']);
});
