import { expect, test, type Page } from '@playwright/test';

/** Handle of the fixture agent served by the mock API (set-model.200.json). */
const AGENT_HANDLE = 'triage-bot';
const SIGN_IN_PROMPT = 'Sign in to talk to your agents';

/** Records uncaught page errors so the test can assert there were none. */
function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** Keeps the live-stream WebSocket (not served by the mock) from erroring. */
async function stubStream(page: Page): Promise<void> {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
}

test('signs in through the stubbed OIDC provider and lists the agent', async ({ page }) => {
  const errors = collectPageErrors(page);
  await stubStream(page);
  await page.goto('/');
  await expect(page.getByText(SIGN_IN_PROMPT)).toBeVisible();
  await page.getByRole('button', { name: 'Sign in' }).click();
  const rail = page.getByRole('navigation', { name: 'Agents' });
  await expect(rail.getByRole('button', { name: new RegExp(AGENT_HANDLE) })).toBeVisible();
  await expect(page.getByText(SIGN_IN_PROMPT)).toHaveCount(0);
  expect(errors).toEqual([]);
});
