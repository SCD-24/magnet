import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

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
 * Signs in through the stubbed OIDC provider and waits for the chat header.
 * @param page - the Playwright page.
 */
export async function signIn(page: Page): Promise<void> {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
  await expect(page.locator('.chat-header-name')).toBeVisible();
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
