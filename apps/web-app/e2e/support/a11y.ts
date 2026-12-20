import AxeBuilder from '@axe-core/playwright';
import type { AliveStatus } from '@magnet/runtime-contracts';
import { expect, type Locator, type Page, type WebSocketRoute } from '@playwright/test';

const BLOCKING_IMPACTS = ['serious', 'critical'];
const JSON_INDENT = 2;

export function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

const CALLBACK_PATH = '/callback';

async function openSignedIn(page: Page, ready: Locator): Promise<void> {
  const reachedCallback = page.waitForURL((url) => url.pathname === CALLBACK_PATH);
  const alreadyReady = ready.waitFor({ state: 'visible' });
  void reachedCallback.catch(() => undefined);
  void alreadyReady.catch(() => undefined);
  await page.goto('/');
  await Promise.race([reachedCallback, alreadyReady]);
  if (new URL(page.url()).pathname === CALLBACK_PATH) {
    await page.waitForURL((url) => url.pathname !== CALLBACK_PATH);
  }
  await expect(ready).toBeVisible();
}

export async function signIn(
  page: Page,
  ready: (page: Page) => Locator = (p) => p.locator('.chat-header-name'),
): Promise<void> {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await openSignedIn(page, ready(page));
}

export type PushEvent = (event: {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  occurred_at?: string;
}) => void;

const STREAM_SUBSCRIBERS = 2;

interface StreamTap {
  sockets: Set<WebSocketRoute>;
  subscribed: Set<WebSocketRoute>;
  authFrames: number;
}

const taps = new WeakMap<Page, StreamTap>();

function isAuthFrame(message: string | Buffer): boolean {
  try {
    return (JSON.parse(String(message)) as { type?: unknown }).type === 'auth';
  } catch {
    return false;
  }
}

function tapSocket(tap: StreamTap, route: WebSocketRoute): void {
  tap.sockets.add(route);
  route.onMessage((message) => {
    if (!isAuthFrame(message)) return;
    tap.subscribed.add(route);
    tap.authFrames += 1;
  });
  void route.onClose(() => {
    tap.sockets.delete(route);
    tap.subscribed.delete(route);
  });
}

export async function signInWithStream(page: Page): Promise<PushEvent> {
  const tap: StreamTap = { sockets: new Set(), subscribed: new Set(), authFrames: 0 };
  const { sockets } = tap;
  taps.set(page, tap);
  await page.routeWebSocket(/\/v1\/stream/, (route) => tapSocket(tap, route));
  await openSignedIn(page, page.locator('.chat-header-name'));
  await expect.poll(() => tap.subscribed.size).toBeGreaterThanOrEqual(STREAM_SUBSCRIBERS);
  return (event) => {
    for (const socket of sockets) socket.send(JSON.stringify({ type: 'event', event }));
  };
}

export function pushAlive(page: Page, taskId: string, status?: AliveStatus): void {
  const tap = taps.get(page);
  if (!tap) throw new Error('pushAlive needs a page signed in with signInWithStream');
  const frame = JSON.stringify({ type: 'alive', taskId, ...(status ? { status } : {}) });
  for (const socket of tap.sockets) socket.send(frame);
}

export async function resubscribed(page: Page, action: () => Promise<void>): Promise<void> {
  const tap = taps.get(page);
  if (!tap) throw new Error('resubscribed needs a page signed in with signInWithStream');
  const before = tap.authFrames;
  await action();
  await expect.poll(() => tap.authFrames).toBeGreaterThan(before);
  await expect.poll(() => tap.subscribed.size).toBeGreaterThanOrEqual(STREAM_SUBSCRIBERS);
}

export async function expectNoViolations(page: Page, include: string): Promise<void> {
  const results = await new AxeBuilder({ page }).include(include).analyze();
  const found = results.violations.map((violation) => ({
    rule: violation.id,
    impact: violation.impact,
    targets: violation.nodes.map((node) => node.target.join(' ')),
  }));
  expect(found, JSON.stringify(found, null, JSON_INDENT)).toEqual([]);
}

export async function expectNoSeriousViolations(page: Page, include: string): Promise<void> {
  const results = await new AxeBuilder({ page }).include(include).analyze();
  const blocking = results.violations
    .filter((violation) => BLOCKING_IMPACTS.includes(violation.impact ?? ''))
    .map((violation) => ({
      rule: violation.id,
      impact: violation.impact,
      help: violation.help,
      targets: violation.nodes.map((node) => node.target.join(' ')),
    }));
  expect(blocking, JSON.stringify(blocking, null, JSON_INDENT)).toEqual([]);
}
