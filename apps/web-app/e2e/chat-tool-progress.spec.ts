import { expect, test } from '@playwright/test';
import { expectNoSeriousViolations } from './support/a11y';
import { open, start } from './support/pending';
import { pendingTurnHistory, toolCallEvents } from './mock/thread';

const THREAD_ROOT = '.thread';
const TWO = 2;

test.describe('live tool progress', () => {
  test('shows each tool live under the pending reply, cleared by the reply', async ({ page }) => {
    const app = await open(page);
    await start(page, app);
    const task = 'task-tools';
    app.push({
      id: 'created-t',
      type: 'task.created',
      payload: { threadId: app.threadId(), taskId: task },
    });
    const [startOne, endOne] = toolCallEvents(task, 1);
    const [startTwo, endTwo] = toolCallEvents(task, TWO, 'error');
    const tools = page.locator('.turn-streaming .tool-progress-item');
    app.push(startOne);
    await expect(tools).toHaveText(['Command — running']);
    app.push(endOne);
    app.push(startTwo);
    await expect(tools).toHaveText(['Command — done', 'Command — running']);
    app.push(endTwo);
    await expect(tools.nth(1)).toHaveText('Command — failed');
    await expectNoSeriousViolations(page, THREAD_ROOT);
    app.push({
      id: 'reply-t',
      type: 'agent.reply',
      payload: { threadId: app.threadId(), text: 'Ran it.', taskId: task },
    });
    await expect(page.locator('.turn-agent .turn-bubble')).toContainText('Ran it.');
    await expect(page.locator('.tool-progress-item')).toHaveCount(0);
  });

  test('a reload mid-task keeps the turn pending but shows no stale tool lines', async ({
    page,
  }) => {
    const app = await open(page);
    await start(page, app, 'Run it');
    const task = 'task-reload';
    const created = { threadId: app.threadId(), taskId: task };
    app.push({ id: 'created-reload', type: 'task.created', payload: created });
    const [startOne] = toolCallEvents(task, 1);
    app.push(startOne);
    await expect(page.locator('.turn-streaming .tool-progress-item')).toHaveText([
      'Command — running',
    ]);
    const thread = {
      thread_id: app.threadId(),
      last_event_id: 'ev-1',
      last_activity_at: '2026-03-04T09:30:00.000Z',
    };
    await page.route('**/v1/agents/*/threads*', (route) =>
      route.fulfill({ json: { threads: [thread] } }),
    );
    const history = pendingTurnHistory(app.threadId(), task, 'Run it');
    await page.route('**/v1/threads/*/events*', (route) =>
      route.fulfill({ json: { events: history, prevBefore: null, openTasks: [] } }),
    );
    await page.reload();
    await expect(page.locator('.turn-user .turn-bubble')).toContainText('Run it');
    await expect(page.locator('.turn-streaming')).toBeVisible();
    await expect(page.locator('.turn-streaming .tool-progress')).toHaveCount(1);
    await expect(page.locator('.tool-progress-item')).toHaveCount(0);
  });
});
