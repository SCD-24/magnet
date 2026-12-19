import { expect, test, type Locator, type Page } from '@playwright/test';
import { fixtureId } from './mock/ids';
import { PLANNING_ID } from './mock/threadStore';
import { expectNoViolations, signInWithStream, type PushEvent } from './support/a11y';
import { MOCK_URL } from './support/visual';

const FALLBACK =
  'Your computer had to restart. Open windows and running programs were lost. Files are kept.';
const ROUTINE =
  'Your computer restarted for a routine security refresh. Open windows were closed. Files in your home folder are kept.';
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };
/** The note's gap to the line above it (--space-2). */
const GAP_PX = 8;

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  expect((await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'three' } })).ok()).toBe(
    true,
  );
  expect((await request.post(`${MOCK_URL}/__mock/threads`)).ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

const notes = (page: Page): Locator => page.locator('.turn-note[data-reason^="computer.restart"]');

/** Opens the latest chat and delivers one fallback and one routine restart on the live stream. */
async function openWithRestarts(page: Page): Promise<PushEvent> {
  const push = await signInWithStream(page);
  await expect(page.getByRole('list', { name: 'Conversation' })).toContainText(
    'The release lead signs off.',
  );
  const sourceEventId = (n: number): string => fixtureId('rstsrc', n);
  const restart = (n: number, kind: 'fallback' | 'routine') => ({
    id: fixtureId('rstrt', n),
    type: 'thread.computer_restarted',
    payload: { threadId: PLANNING_ID, kind, sourceEventId: sourceEventId(n) },
  });
  push(restart(1, 'fallback'));
  push(restart(2, 'routine'));
  await expect(notes(page)).toHaveCount(2);
  return push;
}

for (const scheme of ['light', 'dark'] as const) {
  for (const [name, viewport] of [
    ['390px', PHONE],
    ['1280px', DESKTOP],
  ] as const) {
    test(`restart notes read as two plain lines at ${name}, ${scheme}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: scheme });
      await openWithRestarts(page);
      await expect(notes(page).nth(0)).toHaveText(FALLBACK);
      await expect(notes(page).nth(1)).toHaveText(ROUTINE);
      await expect(notes(page).locator('a, button')).toHaveCount(0);
      const [first, second] = await notes(page).evaluateAll((els) =>
        els.map((el) => el.getBoundingClientRect()),
      );
      if (!first || !second) throw new Error('two notes expected');
      // Separate lines: the second starts at least one gap below the first ends.
      expect(second.top - first.bottom).toBeGreaterThanOrEqual(GAP_PX - 1);
      await expectNoViolations(page, '.thread-list');
    });
  }
}

test('the newest restart note is announced once in the polite live region', async ({ page }) => {
  await openWithRestarts(page);
  const live = page.locator('[aria-live="polite"]').filter({ hasText: ROUTINE });
  await expect(live).toHaveCount(1);
});
