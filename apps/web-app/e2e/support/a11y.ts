import AxeBuilder from '@axe-core/playwright';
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
  await page.goto('/');
  await expect(ready(page)).toBeVisible();
}

/** Pushes one event to the page as the live stream would. */
export type PushEvent = (event: {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  occurred_at?: string;
}) => void;

/**
 * Like signIn, but keeps the stubbed stream socket so a test can push events into the page.
 * @param page - the Playwright page.
 * @returns a function that delivers an event on the live stream.
 */
export async function signInWithStream(page: Page): Promise<PushEvent> {
  // The app opens one socket per subscriber (the chat and the rail); the real stream sends every
  // event to each of them, so an event is pushed to every socket that is still open.
  const sockets = new Set<WebSocketRoute>();
  await page.routeWebSocket(/\/v1\/stream/, (route) => {
    sockets.add(route);
    void route.onClose(() => sockets.delete(route));
  });
  await page.goto('/');
  await expect(page.locator('.chat-header-name')).toBeVisible();
  await expect.poll(() => sockets.size > 0).toBe(true);
  return (event) => {
    for (const socket of sockets) socket.send(JSON.stringify({ type: 'event', event }));
  };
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
