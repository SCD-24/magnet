import AxeBuilder from '@axe-core/playwright';
import type { AliveStatus } from '@magnet/runtime-contracts';
import { expect, type Locator, type Page, type WebSocketRoute } from '@playwright/test';

/** Axe impact levels that fail a scan. */
const BLOCKING_IMPACTS = ['serious', 'critical'];
const JSON_INDENT = 2;

/** Records uncaught page errors so the test can assert there were none. */
export function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** Path the stubbed provider redirects back to (CALLBACK_PATH in src/auth.ts). */
const CALLBACK_PATH = '/callback';

/**
 * Opens the app signed out and follows the stubbed OIDC round trip one step at a time, each with
 * its own condition, so a slow step is waited for by that step and not by the ready check: the
 * app redirects to the provider, which sends it back to /callback with a code; once the token
 * exchange is done the app replaces /callback with '/', and only then is the ready element awaited.
 * A page that already holds a session (a reload, or a second open in the same context) never visits
 * /callback, so the ready element showing first also ends the first step.
 * @param page - the Playwright page.
 * @param ready - the element a signed-in page shows.
 */
async function openSignedIn(page: Page, ready: Locator): Promise<void> {
  // Listening before the goto so a fast redirect cannot be missed; the loser of the race is
  // abandoned, so its eventual timeout is swallowed.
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

/**
 * Signs in through the stubbed OIDC provider and waits for the element `ready` returns, by default
 * the chat header name.
 * @param page - the Playwright page.
 * @param ready - builds the locator to wait for visible after sign-in.
 */
export async function signIn(
  page: Page,
  ready: (page: Page) => Locator = (p) => p.locator('.chat-header-name'),
): Promise<void> {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await openSignedIn(page, ready(page));
}

/** Pushes one event to the page as the live stream would. */
export type PushEvent = (event: {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  occurred_at?: string;
}) => void;

/** The app's stream subscribers on a signed-in chat page: the chat and the rail. */
const STREAM_SUBSCRIBERS = 2;

/** The stubbed stream sockets of one page: all open ones, the subscribed ones, auth frames seen. */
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

/** Tracks one socket; it is subscribed once the app sends its auth frame, which it does on open. */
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

/**
 * Like signIn, but keeps the stubbed stream sockets so a test can push events into the page.
 * Returns once the chat and the rail have both subscribed, so a pushed event reaches each of them.
 * @param page - the Playwright page.
 * @returns a function that delivers an event on the live stream.
 */
export async function signInWithStream(page: Page): Promise<PushEvent> {
  // The app opens one socket per subscriber (the chat and the rail); the real stream sends every
  // event to each of them, so an event is pushed to every socket that is still open.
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

/**
 * Pushes one alive frame to every open stream socket of the page, as the live stream sends while a
 * task's step is running.
 * @param page - a page signed in with signInWithStream.
 * @param taskId - the task the frame is for.
 * @param status - the step's live status, if any; omitted for a plain heartbeat.
 */
export function pushAlive(page: Page, taskId: string, status?: AliveStatus): void {
  const tap = taps.get(page);
  if (!tap) throw new Error('pushAlive needs a page signed in with signInWithStream');
  const frame = JSON.stringify({ type: 'alive', taskId, ...(status ? { status } : {}) });
  for (const socket of tap.sockets) socket.send(frame);
}

/**
 * Runs an action that makes the chat subscribe again (it opens a new stream socket when its
 * thread changes, as on opening a room), then waits for that socket's auth frame. An event pushed
 * before it would miss the new socket and be lost.
 * @param page - a page signed in with signInWithStream.
 * @param action - the step that changes the chat's thread.
 */
export async function resubscribed(page: Page, action: () => Promise<void>): Promise<void> {
  const tap = taps.get(page);
  if (!tap) throw new Error('resubscribed needs a page signed in with signInWithStream');
  const before = tap.authFrames;
  await action();
  await expect.poll(() => tap.authFrames).toBeGreaterThan(before);
  await expect.poll(() => tap.subscribed.size).toBeGreaterThanOrEqual(STREAM_SUBSCRIBERS);
}

/**
 * Scans one region with axe and fails on any violation, whatever its impact.
 * @param page - the Playwright page.
 * @param include - CSS selector of the region to scan.
 */
export async function expectNoViolations(page: Page, include: string): Promise<void> {
  const results = await new AxeBuilder({ page }).include(include).analyze();
  const found = results.violations.map((violation) => ({
    rule: violation.id,
    impact: violation.impact,
    targets: violation.nodes.map((node) => node.target.join(' ')),
  }));
  expect(found, JSON.stringify(found, null, JSON_INDENT)).toEqual([]);
}

/**
 * Scans one region with axe and fails on serious or critical violations.
 * @param page - the Playwright page.
 * @param include - CSS selector of the region to scan.
 */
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
