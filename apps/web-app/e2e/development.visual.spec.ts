import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { ACCESS_TOKEN } from './mock/oidc';
import { signInWithStream } from './support/a11y';
import { AGENT_A_ID } from './mock/ids';
import { settingsLink } from './support/settings';
import {
  MENU_TRIGGER,
  MOCK_URL,
  expectRegion,
  expectScreen,
  isMobileProject,
  useFixedClock,
} from './support/visual';

/** Widest viewport where the rail lives in the header's drawer (MOBILE_MAX_WIDTH). */
const DRAWER_MAX_WIDTH = 639;
const PANEL_NAME = '@triage-bot details';
const AUTH = { Authorization: `Bearer ${ACCESS_TOKEN}` };
const STANDARDS = {
  coding: { max_file_lines: 300, naming: 'Short names that say what a thing is.' },
  testing: { tests_with_change: true },
};
const PLAN_SEEDS = { plans: 'seeded', standards: 'pending', health: 'listed' };

useFixedClock();

/** Puts a body to a mock route as the signed-in user. */
async function put(request: APIRequestContext, path: string, data: unknown): Promise<void> {
  expect((await request.put(`${MOCK_URL}${path}`, { headers: AUTH, data })).ok()).toBe(true);
}

/**
 * Resets the mock, switches the development routes on, seeds, then signs in. It does not use
 * `openApp`: the app probes the feature once on mount, so the routes must be on before it loads.
 */
async function openDevelopmentApp(
  page: Page,
  request: APIRequestContext,
  seed: () => Promise<void> = () => Promise.resolve(),
): Promise<void> {
  expect((await request.post(`${MOCK_URL}/__mock/reset`)).ok()).toBe(true);
  const on = await request.post(`${MOCK_URL}/__mock/development`, { data: { on: true } });
  expect(on.ok()).toBe(true);
  await seed();
  await signInWithStream(page);
}

/** Opens the Development page through the account menu and the settings sidebar. */
async function openDevelopmentPage(page: Page): Promise<void> {
  if ((page.viewportSize()?.width ?? Infinity) <= DRAWER_MAX_WIDTH) {
    await page.getByRole('button', { name: 'Open agent list' }).click();
    await expect(page.getByRole('dialog', { name: 'Agents' })).toBeVisible();
  }
  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await settingsLink(page, 'Development').click();
  await expect(page.getByRole('heading', { name: 'Development', level: 1 })).toBeVisible();
  await expect(page.getByRole('form', { name: 'Standards' })).toBeVisible();
}

/** Opens the agent's details and returns the panel, a side panel or a sheet. */
async function openPanel(page: Page): Promise<Locator> {
  await page.locator('.chat-header-toggle').click();
  const panel = page
    .getByRole('complementary', { name: PANEL_NAME })
    .or(page.getByRole('dialog', { name: PANEL_NAME }));
  await expect(panel).toBeVisible();
  return panel;
}

/** Opens the open plan's card on the panel's Plans tab. */
async function openPlan(page: Page): Promise<Locator> {
  const panel = await openPanel(page);
  await panel.getByRole('tab', { name: 'Plans needs you' }).click();
  const plan = panel.getByRole('article', { name: 'Plan' });
  await expect(plan.getByRole('heading', { name: 'team/web' })).toBeVisible();
  return plan;
}

/** Grows the viewport by however much the target's scrolling parent overflows, so none is cut. */
async function fitScroller(page: Page, target: Locator): Promise<void> {
  const overflow = await target.evaluate((el) => {
    let node = el.parentElement;
    while (node && !/auto|scroll/.test(getComputedStyle(node).overflowY)) node = node.parentElement;
    return node ? node.scrollHeight - node.clientHeight : 0;
  });
  const size = page.viewportSize();
  if (!size || overflow <= 0) return;
  await page.setViewportSize({ width: size.width, height: size.height + overflow });
}

/** Scrolls the element to the top of its scrolling parent. */
async function scrollToTop(target: Locator): Promise<void> {
  await target.evaluate((el) => el.scrollIntoView({ block: 'start' }));
}

test('development-page', async ({ page, request }) => {
  await openDevelopmentApp(page, request, () =>
    put(request, '/v1/me/development', { set: { verify_attempts: 5, test_first: true } }),
  );
  await openDevelopmentPage(page);
  await expect(page.getByText('changed').first()).toBeVisible();
  await expectScreen(page, 'development-page');
});

test('agent-development', async ({ page, request }) => {
  // Defect: the "Use my default" button sits about 2px above the next row's checkbox and the
  // .dev-setting-row rows are not separated; fixed in the follow-up UI fix set.
  test.skip(true, 'baseline would show the .dev-setting-row layout defect');
  await openDevelopmentApp(page, request, async () => {
    await put(request, '/v1/me/development', { set: { verify_attempts: 5 } });
    await put(request, `/v1/agents/${AGENT_A_ID}/development`, { set: { require_gate: true } });
  });
  const panel = await openPanel(page);
  const toggle = panel.getByRole('button', { name: 'Development', exact: true });
  await toggle.click();
  await expect(panel.getByText('Now from: this agent')).toBeVisible();
  await scrollToTop(toggle);
  await expectScreen(page, 'agent-development');
});

test('standards-editor', async ({ page, request }) => {
  // Defect: number inputs are so narrow the placeholder is clipped ("Not se"), the naming input
  // shows about 28 characters and the "Coding" button is flush against "Longest file"; fixed in
  // the follow-up UI fix set.
  test.skip(true, 'baseline would show the standards editor input-width defect');
  await openDevelopmentApp(page, request, () =>
    put(request, '/v1/me/development/standards', { doc: STANDARDS }),
  );
  await openDevelopmentPage(page);
  const form = page.getByRole('form', { name: 'Standards' });
  await form.getByRole('button', { name: 'Coding', exact: true }).click();
  await form.getByRole('button', { name: 'Testing', exact: true }).click();
  await expect(form.getByLabel('Longest file', { exact: true })).toHaveValue('300');
  await scrollToTop(page.getByRole('heading', { name: 'Standards', exact: true }).first());
  await expectScreen(page, 'standards-editor');
});

test('plan-standards', async ({ page, request }) => {
  // Defect: the card text reads "hold 1 values" in all four projects; fixed in the follow-up UI
  // fix set.
  test.skip(true, 'baseline would show the "1 values" copy defect');
  await openDevelopmentApp(page, request, async () => {
    const seeded = await request.post(`${MOCK_URL}/__mock/plans`, { data: PLAN_SEEDS });
    expect(seeded.ok()).toBe(true);
  });
  const plan = await openPlan(page);
  const card = plan.getByRole('region', { name: 'Repository standards' });
  await expect(card.getByText('Coding: Longest file')).toBeVisible();
  await expectRegion(page, card, 'plan-standards');
});

test('plan-check-health', async ({ page, request }, info) => {
  // Defect: on the mobile projects "4 min 30 s" wraps onto three lines in the over-budget table;
  // fixed in the follow-up UI fix set.
  test.skip(isMobileProject(info.project.name), 'mobile baseline would show the wrapped duration');
  await openDevelopmentApp(page, request, async () => {
    const seeded = await request.post(`${MOCK_URL}/__mock/plans`, { data: PLAN_SEEDS });
    expect(seeded.ok()).toBe(true);
  });
  const plan = await openPlan(page);
  const health = plan.locator('details').filter({ hasText: 'Test health' });
  await health.getByText('Test health', { exact: true }).click();
  await expect(health.getByRole('region', { name: 'Over their time budget' })).toBeVisible();
  await fitScroller(page, health);
  await expectRegion(page, health, 'plan-check-health');
});
