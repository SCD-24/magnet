import { expect, test, type Locator } from '@playwright/test';
import type { ToolTarget } from '@magnet/runtime-contracts';
import { expectNoSeriousViolations, resubscribed, type PushEvent } from './support/a11y';
import { open, start } from './support/pending';
import { MOCK_URL, openApp } from './support/visual';
import { AGENT_A_ID } from './mock/ids';
import { pendingTurnHistory, toolCallEvents } from './mock/thread';

const THREAD_ROOT = '.thread';
const TWO = 2;
const THREE = 3;
const ROOM_ID = 'e2e-room-launch';
const LONG_VALUE_LENGTH = 600;
const PATH_TARGET: ToolTarget = { kind: 'path', value: 'notes/plan.md' };
const COMMAND_TARGET: ToolTarget = { kind: 'command', value: 'npm test' };
const LONG_TARGET: ToolTarget = { kind: 'path', value: 'x'.repeat(LONG_VALUE_LENGTH) };

/** The tool.started of the task's nth call, carrying a target of a tool that takes its kind. */
function startedWith(task: string, n: number, target: ToolTarget) {
  const [started] = toolCallEvents(task, n);
  const tool =
    target.kind === 'command'
      ? { toolRef: 'computer@1:exec', action: 'exec' }
      : { toolRef: 'files@1:read', action: 'read' };
  return { ...started, payload: { ...started.payload, ...tool, target } };
}

/** Pushes three running calls: a path, a long unbroken value and one without a target. */
async function pushTargetCalls(push: PushEvent, task: string, first: ToolTarget): Promise<void> {
  await push(startedWith(task, 1, first));
  await push(startedWith(task, TWO, LONG_TARGET));
  await push(toolCallEvents(task, THREE)[0]);
}

/** The line's toggle and the detail it controls, checked to start collapsed. */
async function collapsedLine(line: Locator, label: string) {
  const toggle = line.getByRole('button', { name: `${label} — running` });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const detail = line.locator('.tool-progress-detail');
  await expect(detail).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-controls', (await detail.getAttribute('id')) ?? '');
  return { toggle, detail };
}

async function expectExpanded(toggle: Locator, detail: Locator, text: string): Promise<void> {
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(detail).toBeVisible();
  await expect(detail).toHaveText(text);
}

async function expectCollapsed(toggle: Locator, detail: Locator): Promise<void> {
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(detail).toBeHidden();
}

/** The detail wraps its text: nothing scrolls sideways and it ends inside the container. */
async function expectContained(detail: Locator, container: Locator): Promise<void> {
  const size = await detail.evaluate((element) => ({
    overflow: element.scrollWidth - element.clientWidth,
    right: element.getBoundingClientRect().right,
  }));
  const box = await container.boundingBox();
  expect(size.overflow).toBeLessThanOrEqual(0);
  expect(size.right).toBeLessThanOrEqual((box?.x ?? 0) + (box?.width ?? 0));
}

/** The long value opens inside the container, and the line without a target has no button. */
async function expectLongAndPlainLines(lines: Locator, container: Locator): Promise<void> {
  const long = await collapsedLine(lines.nth(1), 'File read');
  await long.toggle.click();
  await expectExpanded(long.toggle, long.detail, LONG_TARGET.value);
  await expectContained(long.detail, container);
  await expect(lines.nth(TWO)).toHaveText('Command — running');
  await expect(lines.nth(TWO).getByRole('button')).toHaveCount(0);
}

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

test.describe('tool call targets', () => {
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });

  test('a 1:1 chat opens and closes a tool line with the mouse', async ({ page }) => {
    const app = await open(page);
    await start(page, app);
    const task = 'task-target';
    const payload = { threadId: app.threadId(), taskId: task };
    app.push({ id: 'created-target', type: 'task.created', payload });
    await pushTargetCalls(app.push, task, PATH_TARGET);
    const lines = page.locator('.turn-streaming .tool-progress-item');
    const { toggle, detail } = await collapsedLine(lines.first(), 'File read');
    await toggle.click();
    await expectExpanded(toggle, detail, PATH_TARGET.value);
    await expectNoSeriousViolations(page, THREAD_ROOT);
    await toggle.click();
    await expectCollapsed(toggle, detail);
    await expectLongAndPlainLines(lines, page.locator(THREAD_ROOT));
  });

  test('a room opens and closes a tool line with the keyboard', async ({ page, request }) => {
    const push = await openApp(page, request, { agents: 'two' });
    const room = page.getByRole('region', { name: 'Room Launch plan' });
    await resubscribed(page, async () => {
      const rooms = page.getByRole('list', { name: 'Rooms' });
      await rooms.getByRole('button', { name: /Launch plan/ }).click();
      await expect(room).toBeVisible();
    });
    const task = 'task-room-target';
    const payload = { threadId: ROOM_ID, taskId: task, ownerAgentId: AGENT_A_ID };
    await push({ id: 'created-room-target', type: 'task.created', payload });
    await pushTargetCalls(push, task, COMMAND_TARGET);
    const lines = room.locator('.turn-streaming .tool-progress-item');
    const { toggle, detail } = await collapsedLine(lines.first(), 'Command');
    await toggle.focus();
    for (const key of ['Enter', 'Space']) {
      await page.keyboard.press(key);
      await expectExpanded(toggle, detail, `$ ${COMMAND_TARGET.value}`);
      await page.keyboard.press(key);
      await expectCollapsed(toggle, detail);
    }
    await expectLongAndPlainLines(lines, room);
  });
});
