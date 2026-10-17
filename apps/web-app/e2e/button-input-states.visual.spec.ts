import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { expectScreen, isMobileProject, openApp, useFixedClock } from './support/visual';

/**
 * Buttons, inputs and selects in every state of docs/design/visual-spec.md section 3, rendered by
 * the app's shared stylesheet on a fixture sheet laid over the signed-in app. Computed styles pin
 * the numbers; the snapshots pin the look in light and dark. Under a coarse pointer (the mobile
 * projects) the sheet is captured once more as button-input-states-touch.
 */

useFixedClock();

const FIXTURE = `
<section class="states-fixture" aria-label="Control states"
  style="position:fixed;inset:0;z-index:1000;overflow:auto;padding:var(--space-5);
  background:var(--color-bg);color:var(--color-text)">
  <div style="display:flex;flex-wrap:wrap;gap:var(--space-3);align-items:center;margin-bottom:var(--space-5)">
    <button type="button" class="button button-primary" data-testid="primary">Primary</button>
    <button type="button" class="button button-primary" data-testid="primary-disabled" disabled>Primary disabled</button>
    <button type="button" class="button" data-testid="secondary">Secondary</button>
    <button type="button" class="button" data-testid="secondary-disabled" disabled>Secondary disabled</button>
    <button type="button" class="button button-deny" data-testid="danger">Danger</button>
    <button type="button" class="button button-sm" data-testid="small">Small</button>
    <button type="button" class="button button-icon" data-testid="icon" aria-label="Close">&times;</button>
  </div>
  <div class="states-grid" style="display:grid;grid-template-columns:repeat(3,260px);gap:var(--space-3) var(--space-5)">
    <label class="field">Default<input data-testid="input" value="Value"></label>
    <label class="field">Focused<input data-testid="input-focused" value="Value"></label>
    <label class="field">Invalid<input data-testid="input-invalid" value="Value" aria-invalid="true"></label>
    <label class="field">Disabled<input data-testid="input-disabled" value="Value" disabled></label>
    <label class="field">Select
      <select data-testid="select"><option>Option one</option><option>Option two</option></select>
    </label>
    <label class="field">Invalid select
      <select data-testid="select-invalid" aria-invalid="true"><option>Option one</option></select>
    </label>
  </div>
</section>`;

/** Resolves a theme custom property to the colour the browser computes for it. */
async function color(page: Page, token: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, token);
}

async function showFixture(page: Page): Promise<void> {
  await page.evaluate((html) => document.body.insertAdjacentHTML('beforeend', html), FIXTURE);
  await page.getByTestId('input-focused').focus();
}

const SELECT_WIDTH = 260;
const CHEVRON_PADDING = 28;

function box(locator: Locator): Promise<{ width: number; height: number }> {
  return locator.evaluate((el) => {
    const { width, height } = el.getBoundingClientRect();
    return { width, height };
  });
}

type Ctx = { page: Page; request: APIRequestContext };

async function checkButtonSizes({ page }: Ctx): Promise<void> {
  for (const id of ['primary', 'secondary', 'danger', 'primary-disabled']) {
    const button = page.getByTestId(id);
    await expect(button).toHaveCSS('height', '36px');
    await expect(button).toHaveCSS('padding-left', '16px');
    await expect(button).toHaveCSS('padding-right', '16px');
    await expect(button).toHaveCSS('border-radius', '8px');
    await expect(button).toHaveCSS('font-size', '14px');
    await expect(button).toHaveCSS('font-weight', '500');
  }
  await expect(page.getByTestId('small')).toHaveCSS('height', '28px');
  expect(await box(page.getByTestId('icon'))).toEqual({ width: 32, height: 32 });
}

async function checkPrimary({ page }: Ctx): Promise<void> {
  const primary = page.getByTestId('primary');
  await expect(primary).toHaveCSS('background-color', await color(page, '--color-accent'));
  await expect(primary).toHaveCSS('color', await color(page, '--color-on-accent'));
  await expect(primary).toHaveCSS('transform', 'none');

  await primary.hover();
  await expect(primary).toHaveCSS('background-color', await color(page, '--color-accent-strong'));
  await expect(primary).toHaveScreenshot('button-primary-hover.png');

  await page.mouse.down();
  try {
    await expect(primary).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 1)');
    await expect(primary).toHaveScreenshot('button-primary-pressed.png');
  } finally {
    await page.mouse.up();
  }
}

async function checkPrimaryDisabled({ page }: Ctx): Promise<void> {
  const disabled = page.getByTestId('primary-disabled');
  await expect(disabled).toHaveCSS('opacity', '0.4');
  await expect(disabled).toHaveCSS('cursor', 'not-allowed');
  await expect(disabled).toHaveCSS('background-color', await color(page, '--color-accent'));
}

async function checkSecondary({ page }: Ctx): Promise<void> {
  const secondary = page.getByTestId('secondary');
  const border = await color(page, '--color-border-strong');
  await expect(secondary).toHaveCSS('background-color', await color(page, '--color-surface'));
  await expect(secondary).toHaveCSS('border-top-color', border);
  await expect(secondary).toHaveCSS('border-top-width', '1px');

  await secondary.hover();
  await expect(secondary).toHaveCSS('background-color', await color(page, '--color-surface-2'));
  await expect(secondary).toHaveScreenshot('button-secondary-hover.png');

  await expect(page.getByTestId('secondary-disabled')).toHaveCSS('opacity', '0.4');
  const danger = await color(page, '--color-destructive');
  await expect(page.getByTestId('danger')).toHaveCSS('color', danger);
}

async function checkIcon({ page }: Ctx): Promise<void> {
  const icon = page.getByTestId('icon');
  await expect(icon).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(icon).toHaveCSS('color', await color(page, '--color-text-2'));
  await icon.hover();
  await expect(icon).toHaveCSS('background-color', await color(page, '--color-surface-2'));
  await expect(icon).toHaveCSS('color', await color(page, '--color-text'));
}

async function checkFieldSizes({ page }: Ctx): Promise<void> {
  for (const id of ['input', 'select', 'input-invalid', 'select-invalid']) {
    const control = page.getByTestId(id);
    await expect(control).toHaveCSS('height', '36px');
    await expect(control).toHaveCSS('border-radius', '8px');
    await expect(control).toHaveCSS('padding-left', '12px');
    await expect(control).toHaveCSS('font-size', '15px');
  }
}

async function checkFieldStates({ page }: Ctx): Promise<void> {
  const input = page.getByTestId('input');
  await expect(input).toHaveCSS('border-top-color', await color(page, '--color-border-strong'));
  await expect(input).toHaveCSS('background-color', await color(page, '--color-surface'));
  await input.hover();
  await expect(input).toHaveCSS('border-top-color', await color(page, '--color-text-2'));

  const accent = await color(page, '--color-accent');
  const focused = page.getByTestId('input-focused');
  await expect(focused).toBeFocused();
  await expect(focused).toHaveCSS('border-top-color', accent);
  await expect(focused).toHaveCSS('outline-style', 'solid');
  await expect(focused).toHaveCSS('outline-width', '2px');
  await expect(focused).toHaveCSS('outline-color', accent);
}

async function checkFieldInvalidDisabled({ page }: Ctx): Promise<void> {
  const danger = await color(page, '--color-destructive');
  await expect(page.getByTestId('input-invalid')).toHaveCSS('border-top-color', danger);
  await expect(page.getByTestId('select-invalid')).toHaveCSS('border-top-color', danger);

  const disabled = page.getByTestId('input-disabled');
  await expect(disabled).toHaveCSS('opacity', '0.4');
  await expect(disabled).toHaveCSS('cursor', 'not-allowed');
}

async function checkSelectChevron({ page }: Ctx, testInfo: TestInfo): Promise<void> {
  const select = page.getByTestId('select');
  await expect(select).toHaveCSS('appearance', 'none');
  await expect(select).toHaveCSS('background-size', '16px 16px');
  await expect(select).toHaveCSS('background-repeat', 'no-repeat');
  await expect(select).toHaveCSS('background-image', /data:image\/svg\+xml/);
  const stroke = testInfo.project.name.includes('dark') ? 'a7a4c2' : '55526b';
  await expect(select).toHaveCSS('background-image', new RegExp(stroke));
  const { width, paddingRight } = await select.evaluate((el) => ({
    width: el.getBoundingClientRect().width,
    paddingRight: getComputedStyle(el).paddingRight,
  }));
  expect(width).toBe(SELECT_WIDTH);
  expect(parseFloat(paddingRight)).toBeGreaterThanOrEqual(CHEVRON_PADDING);
}

async function checkTouchTargets({ page }: Ctx): Promise<void> {
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
  for (const id of ['primary', 'secondary', 'input', 'select']) {
    await expect(page.getByTestId(id)).toHaveCSS('height', '44px');
  }
}

async function open(page: Page, request: APIRequestContext): Promise<void> {
  await openApp(page, request);
  await showFixture(page);
}

test.describe('button and input states', () => {
  test.beforeEach(async ({ page, request }, testInfo) => {
    test.skip(isMobileProject(testInfo.project.name), 'desktop states only');
    await open(page, request);
  });

  test('buttons are 36px tall with 16px padding, 8px radius and 14/500 labels', checkButtonSizes);
  test('primary button: accent, hover and pressed', checkPrimary);
  test('primary button: disabled keeps the accent at 40% opacity', checkPrimaryDisabled);
  test('secondary button: surface, border, hover and disabled', checkSecondary);
  test('icon button is transparent and lifts to surface-2 on hover', checkIcon);
  test('inputs and selects are 36px with 12px padding and 8px radius', checkFieldSizes);
  test('inputs: default, hover and focus', checkFieldStates);
  test('inputs: invalid and disabled', checkFieldInvalidDisabled);
  test('select has no native chrome and shows the themed 16px chevron', checkSelectChevron);
  test('matches the baseline', async ({ page }) => {
    await expectScreen(page, 'button-input-states');
  });
});

test.describe('touch targets', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('buttons, inputs and selects grow to 44px under a coarse pointer', async ({
    page,
    request,
  }, info) => {
    test.skip(isMobileProject(info.project.name), 'measured on the desktop projects');
    await open(page, request);
    await checkTouchTargets({ page, request });
  });

  test('matches the touch baseline in light and dark', async ({ page, request }, info) => {
    test.skip(!isMobileProject(info.project.name), 'coarse-pointer snapshot is mobile only');
    await open(page, request);
    await checkTouchTargets({ page, request });
    // The phone is narrower than the three-column sheet: stack the fields.
    await page
      .locator('.states-grid')
      .evaluate((grid) => ((grid as HTMLElement).style.gridTemplateColumns = 'minmax(0, 1fr)'));
    await expectScreen(page, 'button-input-states-touch');
  });
});
