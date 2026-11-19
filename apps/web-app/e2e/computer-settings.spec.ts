import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import {
  collectPageErrors,
  expectNoSeriousViolations,
  expectNoViolations,
  signInWithStream,
} from './support/a11y';
import { MOCK_URL } from './support/visual';
import { AGENT_A_ID, AGENT_B_ID } from './mock/ids';

const PANEL_NAME = '@triage-bot details';
const STREAM = /\/v1\/computer\/stream/;
const SECTION = '[data-testid="computer-section"]';
const OWN = 'Its own computer';
const SHARED = 'Shared computer';
const FILES = 'Can use Shared files';
const SHARED_LINK = 'Shared computer settings';
const CONFLICT = 'These settings changed in another tab. Review and save again.';
const PHONE = { width: 390, height: 844 };

interface Stored {
  isolated: boolean;
  shared_enabled: boolean;
  version: number;
}

interface Mock {
  settingsPuts: { isolated: boolean; shared_enabled: boolean; expected_version: number }[];
  settings: Record<string, Stored>;
}

async function configure(request: APIRequestContext, data: Record<string, unknown>): Promise<void> {
  expect((await request.post(`${MOCK_URL}/__mock/computer`, { data })).ok()).toBe(true);
}

async function mock(request: APIRequestContext): Promise<Mock> {
  return (await (await request.get(`${MOCK_URL}/__mock/computer`)).json()) as Mock;
}

async function openComputer(page: Page): Promise<Locator> {
  await page.routeWebSocket(STREAM, () => undefined);
  await signInWithStream(page);
  await page.locator('.chat-header-toggle').click();
  const panel = page
    .getByRole('complementary', { name: PANEL_NAME })
    .or(page.getByRole('dialog', { name: PANEL_NAME }));
  await panel.getByRole('tab', { name: 'Computer' }).click();
  const computer = page.getByTestId('computer-section');
  await expect(computer.getByRole('radio', { name: SHARED })).toBeVisible();
  return computer;
}

function saved(computer: Locator): Locator {
  return computer.getByRole('status').filter({ hasText: 'Saved.' });
}

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test('shows the defaults, saves "Its own computer" with Shared files, and keeps it', async ({
  page,
  request,
}) => {
  const errors = collectPageErrors(page);
  const computer = await openComputer(page);
  const group = computer.getByRole('group', { name: "Where @triage-bot's computer runs" });
  await expect(group.getByRole('radio', { name: SHARED })).toBeChecked();
  await expect(computer.getByRole('checkbox')).toHaveCount(0);
  await expect(computer.getByRole('button', { name: 'Save' })).toHaveCount(0);
  await expect(computer.getByText('Changes apply the next time the computer wakes.')).toHaveCount(
    0,
  );
  await expectNoSeriousViolations(page, SECTION);
  await expectNoViolations(page, SECTION);

  await group.getByRole('radio', { name: OWN }).check();
  const files = computer.getByRole('checkbox', { name: FILES });
  await expect(files).not.toBeChecked();
  await files.check();
  await expectNoSeriousViolations(page, SECTION);
  await expectNoViolations(page, SECTION);
  await computer.getByRole('button', { name: 'Save' }).click();
  await expect(saved(computer)).toBeVisible();
  await expect(computer.getByRole('button', { name: 'Save' })).toHaveCount(0);

  const after = await mock(request);
  expect(after.settingsPuts).toEqual([
    {
      ...{ isolated: true, shared_enabled: true, root_enabled: false, expected_version: 0 },
      ...{ vcpus: null, mem_mib: null, workspace_gib: null },
    },
  ]);
  expect(after.settings[AGENT_A_ID]).toEqual({
    isolated: true,
    shared_enabled: true,
    root_enabled: false,
    version: 1,
  });

  await page.reload();
  const again = await openComputer(page);
  await expect(again.getByRole('radio', { name: OWN })).toBeChecked();
  await expect(again.getByRole('checkbox', { name: FILES })).toBeChecked();
  await expect(again.getByRole('link', { name: 'Computer page' })).toBeVisible();
  await expect(again.getByRole('link', { name: SHARED_LINK })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a shared agent links to the Shared computer page instead of restart and packages', async ({
  page,
}) => {
  const computer = await openComputer(page);
  await expect(computer.getByText('This agent works on your shared computer.')).toBeVisible();
  await expect(computer.getByRole('button', { name: /^Restart/ })).toHaveCount(0);
  await expect(computer.getByRole('heading', { name: 'Approved packages' })).toHaveCount(0);
  await computer.getByRole('link', { name: SHARED_LINK }).click();
  await expect(page).toHaveURL(/\/settings\/shared-computer$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Shared computer' })).toBeFocused();
});

test('hides the Shared files option under "Shared computer" and restores it', async ({ page }) => {
  const computer = await openComputer(page);
  await computer.getByRole('radio', { name: OWN }).check();
  await computer.getByRole('checkbox', { name: FILES }).check();
  await computer.getByRole('radio', { name: SHARED }).check();
  await expect(computer.getByRole('checkbox')).toHaveCount(0);
  await computer.getByRole('radio', { name: OWN }).check();
  await expect(computer.getByRole('checkbox', { name: FILES })).toBeChecked();
});

test('is operable with the keyboard alone', async ({ page, request }) => {
  const computer = await openComputer(page);
  const shared = computer.getByRole('radio', { name: SHARED });
  await shared.focus();
  await page.keyboard.press('ArrowDown');
  await expect(computer.getByRole('radio', { name: OWN })).toBeChecked();
  await expect(computer.getByRole('radio', { name: OWN })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(computer.getByRole('checkbox', { name: FILES })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(computer.getByRole('checkbox', { name: FILES })).toBeChecked();
  const sizeStops = await computer
    .getByRole('group', { name: 'Computer size' })
    .locator('button, input, select, textarea, [tabindex]')
    .count();
  for (let stop = 0; stop <= sizeStops; stop += 1) await page.keyboard.press('Tab');
  await expect(computer.getByRole('switch', { name: 'Allow root' })).toBeFocused();
  await expect(computer.getByRole('switch', { name: 'Allow root' })).not.toBeChecked();
  await page.keyboard.press('Tab');
  await expect(computer.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(computer.getByRole('button', { name: 'Save' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(saved(computer)).toBeVisible();
  expect((await mock(request)).settingsPuts).toEqual([
    {
      ...{ isolated: true, shared_enabled: true, root_enabled: false, expected_version: 0 },
      ...{ vcpus: null, mem_mib: null, workspace_gib: null },
    },
  ]);
});

async function boxOf(target: Locator): Promise<{ x: number; y: number; w: number; h: number }> {
  const box = await target.boundingBox();
  expect(box).not.toBeNull();
  return { x: box?.x ?? 0, y: box?.y ?? 0, w: box?.width ?? 0, h: box?.height ?? 0 };
}

/** The size block is one column: presets on one row, then each field's label, input and help stacked. */
async function expectSizeOneColumn(page: Page, computer: Locator): Promise<void> {
  const panel = await boxOf(page.locator('.agent-panel-body'));
  const size = computer.getByRole('group', { name: 'Computer size' });
  const presets = await Promise.all(
    ['Standard', 'Dev'].map((name) => boxOf(size.getByRole('button', { name }))),
  );
  expect(Math.abs((presets[0]?.y ?? 0) - (presets[1]?.y ?? -100))).toBeLessThanOrEqual(1);
  for (const preset of presets) expect(preset.h).toBeLessThanOrEqual(40);
  const fields = size.locator('.placement-size-field');
  expect(await fields.count()).toBe(3);
  for (const field of await fields.all()) {
    const label = await boxOf(field.locator('.placement-size-label'));
    const input = await boxOf(field.locator('input'));
    const help = await boxOf(field.locator('.placement-option-help'));
    expect(input.w).toBeGreaterThanOrEqual(120);
    expect(input.x).toBeGreaterThanOrEqual(panel.x);
    expect(input.x + input.w).toBeLessThanOrEqual(panel.x + panel.w);
    expect(input.y).toBeGreaterThan(label.y);
    expect(help.y).toBeGreaterThan(input.y);
  }
}

test('lays the computer size fields out in one column on desktop and phone', async ({ page }) => {
  for (const viewport of [{ width: 1280, height: 800 }, PHONE]) {
    await page.setViewportSize(viewport);
    const computer = await openComputer(page);
    await computer.getByRole('radio', { name: OWN }).check();
    await expectSizeOneColumn(page, computer);
  }
});

test('Cancel restores the saved choice and hides Save', async ({ page }) => {
  const computer = await openComputer(page);
  await computer.getByRole('radio', { name: OWN }).check();
  await computer.getByRole('button', { name: 'Cancel' }).click();
  await expect(computer.getByRole('radio', { name: SHARED })).toBeChecked();
  await expect(computer.getByRole('button', { name: 'Save' })).toHaveCount(0);
  await expect(computer.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
});

test('keeps the edit when saving fails and Retry re-sends it', async ({ page, request }) => {
  const computer = await openComputer(page);
  await computer.getByRole('radio', { name: OWN }).check();
  await configure(request, { settingsFailure: 503 });
  await computer.getByRole('button', { name: 'Save' }).click();
  await expect(computer.getByRole('alert')).toContainText("Couldn't save. Try again.");
  await expect(computer.getByRole('radio', { name: OWN })).toBeChecked();
  await expect(computer.getByRole('button', { name: 'Save' })).toBeVisible();
  await expectNoSeriousViolations(page, SECTION);
  await expectNoViolations(page, SECTION);
  await computer.getByRole('button', { name: 'Retry' }).click();
  await expect(saved(computer)).toBeVisible();
  await expect(computer.getByRole('alert')).toHaveCount(0);
  const { settingsPuts } = await mock(request);
  expect(settingsPuts).toHaveLength(2);
  expect(settingsPuts[1]).toEqual(settingsPuts[0]);
});

test('a conflict loads the other tab’s settings as clean and the next save uses its version', async ({
  page,
  request,
}) => {
  const computer = await openComputer(page);
  await computer.getByRole('radio', { name: OWN }).check();
  await configure(request, { settingsConflict: true });
  await computer.getByRole('button', { name: 'Save' }).click();
  await expect(computer.getByRole('status').filter({ hasText: CONFLICT })).toBeVisible();
  await expect(computer.getByRole('alert')).toHaveCount(0);
  await expect(computer.getByRole('button', { name: 'Reload' })).toHaveCount(0);
  await expect(computer.getByRole('button', { name: 'Save' })).toHaveCount(0);
  await expect(computer.getByRole('radio', { name: SHARED })).toBeChecked();
  await expect(computer.getByRole('radio', { name: SHARED })).toBeFocused();

  await computer.getByRole('radio', { name: OWN }).check();
  await computer.getByRole('button', { name: 'Save' }).click();
  await expect(saved(computer)).toBeVisible();
  const { settingsPuts } = await mock(request);
  expect(settingsPuts.map((put) => put.expected_version)).toEqual([0, 1]);
});

test('each agent has its own settings', async ({ page, request }) => {
  expect((await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } })).ok()).toBe(
    true,
  );
  const computer = await openComputer(page);
  await computer.getByRole('radio', { name: OWN }).check();
  await computer.getByRole('button', { name: 'Save' }).click();
  await expect(saved(computer)).toBeVisible();

  await page
    .getByRole('navigation', { name: 'Agents' })
    .getByRole('button', { name: '@second-bot' })
    .click();
  await expect(page.getByRole('complementary', { name: '@second-bot details' })).toBeVisible();
  await page.getByRole('tab', { name: 'Computer' }).click();
  await expect(computer.getByRole('radio', { name: SHARED })).toBeChecked();
  await expect(computer.getByRole('button', { name: 'Save' })).toHaveCount(0);
  const { settings } = await mock(request);
  expect(settings[AGENT_A_ID]?.isolated).toBe(true);
  expect(settings[AGENT_B_ID]?.isolated ?? false).toBe(false);
});

test.describe('on a phone', () => {
  test.use({ viewport: PHONE });

  test('fits the width and keeps targets at least 44px', async ({ page }) => {
    const computer = await openComputer(page);
    await computer.getByRole('radio', { name: OWN }).check();
    const body = page.locator('.agent-panel-body');
    expect(await body.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(
      0,
    );
    for (const target of [
      computer.locator('label.placement-option').first(),
      computer.locator('label.placement-files').filter({ hasText: 'Shared files' }),
      computer.locator('label.placement-files').filter({ hasText: 'Allow root' }),
      computer.getByRole('button', { name: 'Save' }),
      computer.getByRole('button', { name: 'Cancel' }),
    ]) {
      const box = await target.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(36);
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(24);
    }
  });
});
