import { expect, type Locator, type Page } from '@playwright/test';
import type { AliveStatus } from '@magnet/runtime-contracts';
import { pushAlive, signInWithStream, type PushEvent } from './a11y';

/** The opened app: stream push, recorded sends and send-failure control. */
export interface Harness {
  push: PushEvent;
  /** Pushes an alive frame for a task; a status is a retrying or slow step. */
  alive: (taskId: string, status?: AliveStatus) => void;
  /** Texts of every POST /v1/messages so far. */
  posts: string[];
  threadId: () => string;
  failSends: (fail: boolean) => void;
}

/** Opens the app on a fake clock with POST /v1/messages stubbed (202) and a controllable stream. */
export async function open(page: Page): Promise<Harness> {
  await page.clock.install();
  const posts: string[] = [];
  let threadId = '';
  let fail = false;
  await page.route('**/v1/messages', async (route) => {
    const body = route.request().postDataJSON() as { threadId: string; text: string };
    threadId = body.threadId;
    posts.push(body.text);
    if (fail) await route.fulfill({ status: 500, json: { code: 'internal' } });
    else await route.fulfill({ status: 202, json: { eventId: `ev-${String(posts.length)}` } });
  });
  const push = await signInWithStream(page);
  return {
    push,
    alive: (taskId, status) => {
      pushAlive(page, taskId, status);
    },
    posts,
    threadId: () => threadId,
    failSends: (value) => {
      fail = value;
    },
  };
}

/** Types a message into the composer and presses Enter. */
export async function send(page: Page, text: string): Promise<void> {
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill(text);
  await box.press('Enter');
}

/** Sends a message and waits for the typing indicator. */
export async function start(
  page: Page,
  app: Harness,
  text = 'Summarise this week.',
): Promise<void> {
  await send(page, text);
  await expect(page.locator('.turn-user')).toHaveCount(1);
  await expect(page.locator('.turn-streaming')).toBeVisible();
}

/** Pushes task.created then task.failed (with raw backend text and an optional code). */
export function failEvent(app: Harness, code?: string, id = 'f-1') {
  app.push({
    id: `task.created-${id}`,
    type: 'task.created',
    payload: { threadId: app.threadId(), taskId: 'task-9' },
  });
  app.push({
    id: `task.failed-${id}`,
    type: 'task.failed',
    payload: {
      threadId: app.threadId(),
      taskId: 'task-9',
      error: 'temporal: activity StartToClose timeout (raw)',
      ...(code ? { code } : {}),
    },
  });
}

/** The thread's one polite live region. */
export const live = (page: Page): Locator =>
  page.locator('.thread > .visually-hidden[aria-live="polite"]');

/** Asserts the composer accepts input. */
export async function expectComposerEnabled(page: Page): Promise<void> {
  const box = page.getByRole('textbox', { name: 'Message' });
  await expect(box).toBeEnabled();
  await expect(box).toBeEditable();
}
