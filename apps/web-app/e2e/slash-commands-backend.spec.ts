import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { AGENT_A_ID, AGENT_B_ID, fixtureId } from './mock/ids';
import { ACCESS_TOKEN } from './mock/oidc';
import { PLANNING_ID, ROOM_ID, compactedEvent } from './mock/threadStore';
import { resubscribed, signInWithStream, type PushEvent } from './support/a11y';
import { MOCK_URL } from './support/visual';

const AUTH = { Authorization: `Bearer ${ACCESS_TOKEN}` };
const DIVIDER = 'Earlier messages summarised';

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  const seeded = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'three' } });
  expect(seeded.ok()).toBe(true);
  expect((await request.post(`${MOCK_URL}/__mock/threads`)).ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

const box = (page: Page): Locator => page.getByRole('textbox', { name: 'Message' });
const notice = (page: Page, title: string | RegExp): Locator =>
  page.getByRole('group', { name: title });
const history = (page: Page): Locator => page.getByRole('list', { name: 'Conversation' });
const divider = (page: Page): Locator => page.locator(".turn-note[data-reason='thread.compacted']");
const inherited = (page: Page): Locator => history(page).locator('.turn-inherited');

/** The trailing space (trimmed on send) closes the command and mention popups before Enter. */
async function send(page: Page, text: string): Promise<void> {
  await box(page).fill(`${text} `);
  await box(page).press('Enter');
}

/** Signs in with a live stream and waits for the seeded latest chat. */
async function openChat(page: Page): Promise<PushEvent> {
  const push = await signInWithStream(page);
  await expect(history(page)).toContainText('The release lead signs off.');
  return push;
}

async function openRoom(page: Page): Promise<PushEvent> {
  const push = await openChat(page);
  const rooms = page.getByRole('list', { name: 'Rooms' });
  await resubscribed(page, () => rooms.getByRole('button', { name: /Launch plan/ }).click());
  await expect(history(page)).toContainText('The launch is on track.');
  return push;
}

/** Runs /compact, checks the request, then delivers thread.compacted on the live stream. */
async function compact(page: Page, push: PushEvent, threadId: string, command: string) {
  const posted = page.waitForRequest(`**/v1/threads/${threadId}:compact`);
  await send(page, command);
  const request = await posted;
  await expect(notice(page, 'Compacting…')).toBeVisible();
  await expect(divider(page)).toHaveCount(0);
  push(compactedEvent(threadId));
  await expect(divider(page)).toHaveText(DIVIDER);
  return request.postDataJSON() as unknown;
}

/** Posts a side question, then delivers its echo, task and answer as the stream would. */
async function sideQuestion(page: Page, push: PushEvent, threadId: string, command: string) {
  const posted = page.waitForRequest('**/v1/messages');
  await send(page, command);
  const body = (await posted).postDataJSON() as { text: string; targetAgentId?: string };
  const agentId = body.targetAgentId ?? AGENT_A_ID;
  const taskId = fixtureId('sidetask', 1);
  const payload = { threadId, side: true };
  const asked = { ...payload, text: body.text, targetAgentId: agentId };
  push({ id: fixtureId('sideev', 1), type: 'message.received', payload: asked });
  const task = { ...payload, taskId, ownerAgentId: agentId };
  push({ id: fixtureId('sideev', 2), type: 'task.created', payload: task });
  await expect(page.locator('.turn-user.turn-side')).toContainText('What does ETA mean?');
  await expect(page.locator('.turn-streaming')).toHaveCount(0);
  const answer = { ...payload, taskId, agentId, text: 'Estimated time of arrival.' };
  push({ id: fixtureId('sideev', 3), type: 'agent.reply', payload: answer });
  return body;
}

/** Sets, shows and clears the goal; the chip follows. */
async function useGoal(page: Page): Promise<void> {
  const chip = page.locator('.goal-chip');
  await send(page, '/goal Ship on Friday');
  await expect(notice(page, 'Goal set')).toContainText('Ship on Friday');
  await expect(chip).toContainText('Ship on Friday');
  await send(page, '/goal');
  await expect(notice(page, /^Goal$/)).toContainText('Ship on Friday');
  await send(page, '/goal clear');
  await expect(notice(page, 'Goal cleared')).toBeVisible();
  await expect(chip).toHaveCount(0);
}

/** Opens /resume and returns its card. */
async function resumeList(page: Page): Promise<Locator> {
  await send(page, '/resume');
  return notice(page, 'Resume a chat');
}

async function archivedAt(request: APIRequestContext, threadId: string): Promise<unknown> {
  const url = `${MOCK_URL}/v1/threads/${threadId}/state`;
  const state = (await (await request.get(url, { headers: AUTH })).json()) as Record<
    string,
    unknown
  >;
  return state['archived_at'];
}

test.describe('backend slash commands in a 1:1 chat', () => {
  test('/help lists them', async ({ page }) => {
    await openChat(page);
    await send(page, '/help');
    const names = ['compact', 'context', 'btw', 'resume', 'rename', 'archive', 'goal'];
    for (const name of [...names, 'fork', 'rewind', 'effort', 'feedback']) {
      await expect(notice(page, 'Commands')).toContainText(`/${name}`);
    }
  });

  test('/compact marks the thread live and after a reload; /context shows use', async ({
    page,
  }) => {
    const push = await openChat(page);
    expect(await compact(page, push, PLANNING_ID, '/compact')).toEqual({});
    await page.reload();
    await expect(divider(page)).toHaveText(DIVIDER);
    await send(page, '/context');
    const card = notice(page, 'Context: 25% used');
    await expect(card).toContainText('Model: claude-sonnet-4');
    await expect(card.getByRole('meter', { name: 'Context window in use' })).toBeVisible();
    await expect(card).not.toContainText('estimated');
  });

  test('/resume reopens another chat from the keyboard', async ({ page }) => {
    await openChat(page);
    const item = (await resumeList(page)).getByRole('button', { name: 'Budget review' });
    const list = notice(page, 'Resume a chat');
    await expect(list).toContainText('Spend is on budget.');
    await expect(list.getByRole('button', { name: 'Release planning' })).toHaveCount(0);
    await item.focus();
    await item.press('Enter');
    await expect(history(page)).toContainText('What did we spend?');
    await expect(history(page)).not.toContainText('We ship on Friday.');
  });

  test('/fork keeps the parent history, muted, above the new chat', async ({ page }) => {
    await openChat(page);
    await send(page, '/fork');
    await expect(history(page)).toContainText('Forked from Release planning');
    await expect(inherited(page)).toHaveCount(4);
    await expect(inherited(page).last()).toContainText('The release lead signs off.');
  });

  test("a reply's 'Fork from here' cuts the history at that reply", async ({ page }) => {
    await openChat(page);
    const reply = page.locator('.turn-agent', { hasText: 'We ship on Friday.' });
    await reply.hover();
    await reply.getByRole('button', { name: /^Fork from here/ }).click();
    await expect(history(page)).toContainText('Forked from Release planning');
    await expect(inherited(page)).toHaveCount(2);
    await expect(history(page)).not.toContainText('Who signs off?');
  });

  test('/rewind confirms, forks at the message and archives the old chat', async ({
    page,
    request,
  }) => {
    await openChat(page);
    await send(page, '/rewind');
    const list = notice(page, 'Rewind to which message?');
    await list.getByRole('button', { name: 'We ship on Friday.' }).click();
    const confirm = notice(page, 'Rewind to this message?');
    await expect(confirm).toContainText('Files and actions on the computer are not undone.');
    expect(await archivedAt(request, PLANNING_ID)).toBeNull();
    await confirm.getByRole('button', { name: 'Rewind', exact: true }).click();
    await expect(history(page)).toContainText('Forked from Release planning');
    await expect(inherited(page)).toHaveCount(2);
    expect(await archivedAt(request, PLANNING_ID)).not.toBeNull();
    await expect(await resumeList(page)).not.toContainText('Release planning');
  });

  test('/rename and /archive change the chat and start a new one', async ({ page, request }) => {
    await openChat(page);
    await send(page, '/rename Launch prep');
    await expect(notice(page, 'Chat renamed to Launch prep')).toBeVisible();
    await send(page, '/archive');
    expect(await archivedAt(request, PLANNING_ID)).toBeNull();
    await notice(page, 'Archive this chat?').getByRole('button', { name: 'Archive chat' }).click();
    await expect(page.getByText('The release lead signs off.')).toHaveCount(0);
    const list = await resumeList(page);
    await expect(list).toContainText('Budget review');
    await expect(list).not.toContainText('Launch prep');
  });

  test('a chat archived elsewhere refuses a message and offers New chat', async ({
    page,
    request,
  }) => {
    await openChat(page);
    const data = { archived: true, expected_version: 1 };
    const url = `${MOCK_URL}/v1/threads/${PLANNING_ID}`;
    expect((await request.patch(url, { headers: AUTH, data })).ok()).toBe(true);
    await send(page, 'One more thing');
    const archived = page.locator('.archived-chat');
    await expect(archived).toContainText('This chat is archived');
    await archived.getByRole('button', { name: 'New chat' }).click();
    await expect(page.getByText('The release lead signs off.')).toHaveCount(0);
    await expect(archived).toHaveCount(0);
  });

  test('/btw shows a side answer apart from the thread', async ({ page }) => {
    const push = await openChat(page);
    const body = await sideQuestion(page, push, PLANNING_ID, '/btw What does ETA mean?');
    expect(body).toMatchObject({ side: true, threadId: PLANNING_ID, targetAgentId: AGENT_A_ID });
    const card = page.getByRole('region', { name: 'Side answer from @triage-bot' });
    await expect(card).toContainText('Estimated time of arrival.');
  });

  test('/goal sets, shows and clears the pinned goal', async ({ page }) => {
    await openChat(page);
    await useGoal(page);
  });

  test('/effort follows the model, and the app follows /model and /effort', async ({
    page,
    request,
  }) => {
    const data = { status: 'ok', followPin: true };
    expect((await request.post(`${MOCK_URL}/__mock/overview`, { data })).ok()).toBe(true);
    await openChat(page);
    await send(page, '/effort high');
    await expect(notice(page, 'This model has no effort setting')).toBeVisible();
    await send(page, '/model anthropic/claude-sonnet-4');
    await expect(page.getByRole('button', { name: 'Model: claude-sonnet-4' })).toBeVisible();
    await send(page, '/effort high');
    await expect(notice(page, 'Effort of @triage-bot set to high')).toBeVisible();
    await send(page, '/effort');
    await expect(notice(page, 'Effort of @triage-bot: high')).toBeVisible();
    await send(page, '/effort default');
    await expect(notice(page, 'Effort of @triage-bot set to default')).toBeVisible();
    await send(page, '/effort');
    await expect(notice(page, 'Effort of @triage-bot: default')).toBeVisible();
  });

  test('/feedback sends the report with its thread and client', async ({ page }) => {
    await openChat(page);
    const posted = page.waitForRequest('**/v1/feedback');
    await send(page, '/feedback bug The meter is off');
    expect((await posted).postDataJSON()).toMatchObject({
      kind: 'bug',
      text: 'The meter is off',
      threadId: PLANNING_ID,
      agentId: AGENT_A_ID,
      client: { path: '/' },
    });
    await expect(notice(page, 'Feedback sent')).toBeVisible();
  });
});

test.describe('backend slash commands in a room', () => {
  test('/compact @member marks the room; /context shows an estimate', async ({ page }) => {
    const push = await openRoom(page);
    const body = await compact(page, push, ROOM_ID, '/compact @second-bot');
    expect(body).toEqual({ agentId: AGENT_B_ID });
    await send(page, '/context');
    await expect(notice(page, 'Context: 25% used')).toContainText('(estimated)');
  });

  test('/btw @member shows that member’s side answer', async ({ page }) => {
    const push = await openRoom(page);
    const command = '/btw @second-bot What does ETA mean?';
    const body = await sideQuestion(page, push, ROOM_ID, command);
    expect(body).toMatchObject({ side: true, threadId: ROOM_ID, targetAgentId: AGENT_B_ID });
    const card = page.getByRole('region', { name: 'Side answer from @second-bot' });
    await expect(card).toContainText('Estimated time of arrival.');
  });

  test('/goal sets, shows and clears the room goal', async ({ page }) => {
    await openRoom(page);
    await useGoal(page);
  });
});
