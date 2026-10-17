import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';

/** Handle of the fixture agent served by the mock API. */
const ROW_NAME = '@triage-bot';
const DESKTOP = { width: 1280, height: 800 };
const ROW_HEIGHT = '52px';
const ROW_PADDING = '8px 12px';
const ROW_GAP = '12px';
const ROW_RADIUS = '8px';
const ACCOUNT_HEIGHT = '48px';
const ACCOUNT_AVATAR = '28px';
const LABEL_TEXT = 'TEAMMATES';
const SEMIBOLD = '600';
const MEDIUM = '500';

const rail = (page: Page): Locator => page.getByRole('navigation', { name: 'Agents' });
const row = (page: Page): Locator => rail(page).getByRole('button', { name: ROW_NAME });
const trigger = (page: Page): Locator =>
  page.getByRole('button', { name: 'Account menu for e2e-user' });

/** Reads computed style properties of the first match. */
async function styles(locator: Locator, props: string[]): Promise<Record<string, string>> {
  return locator.evaluate((el, names) => {
    const computed = getComputedStyle(el);
    return Object.fromEntries(names.map((name) => [name, computed.getPropertyValue(name)]));
  }, props);
}

/** Resolves a colour token to the computed rgb() the browser reports for a background. */
async function token(page: Page, name: string): Promise<string> {
  return page.evaluate((variable) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${variable})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, name);
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page);
});

test('the section label reads TEAMMATES', async ({ page }) => {
  await expect(rail(page).locator('.rail-label').first()).toHaveText(LABEL_TEXT);
});

test('rows are 52px with 8/12 padding, 12px gap, 8px radius and no left border', async ({
  page,
}) => {
  const errors = collectPageErrors(page);
  const found = await styles(row(page), [
    'height',
    'padding',
    'column-gap',
    'border-radius',
    'border-left-width',
  ]);
  expect(found).toEqual({
    height: ROW_HEIGHT,
    padding: ROW_PADDING,
    'column-gap': ROW_GAP,
    'border-radius': ROW_RADIUS,
    'border-left-width': '0px',
  });
  expect(errors).toEqual([]);
});

test('the active row has the soft accent fill and a semibold name', async ({ page }) => {
  await expect(row(page)).toHaveAttribute('aria-current', 'true');
  const fill = await styles(row(page), ['background-color']);
  expect(fill['background-color']).toBe(await token(page, '--color-accent-soft'));
  const name = await styles(row(page).locator('.rail-item-name'), ['font-weight', 'color']);
  expect(name['font-weight']).toBe(SEMIBOLD);
  expect(name['color']).toBe(await token(page, '--color-text'));
});

test('the model badge uses the secondary text colour', async ({ page }) => {
  const badge = await styles(row(page).locator('.model-badge'), ['color']);
  expect(badge['color']).toBe(await token(page, '--color-text-2'));
});

test('the account row is a 48px footer row with a 28px avatar and a hairline above', async ({
  page,
}) => {
  const errors = collectPageErrors(page);
  const button = await styles(trigger(page), ['height']);
  expect(button['height']).toBe(ACCOUNT_HEIGHT);
  const avatar = await styles(trigger(page).locator('.account-avatar'), ['width', 'height']);
  expect(avatar).toEqual({ width: ACCOUNT_AVATAR, height: ACCOUNT_AVATAR });
  const name = await styles(trigger(page).locator('.account-username'), [
    'font-size',
    'font-weight',
  ]);
  expect(name).toEqual({ 'font-size': '14px', 'font-weight': MEDIUM });
  await expect(trigger(page).locator('.account-chevron')).toBeVisible();
  const footer = await styles(page.locator('.rail-footer'), ['border-top-width']);
  expect(footer['border-top-width']).toBe('1px');
  expect(errors).toEqual([]);
});

test('the account menu opens upward from the footer row', async ({ page }) => {
  await trigger(page).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  const menuBox = await menu.boundingBox();
  const rowBox = await trigger(page).boundingBox();
  if (!menuBox || !rowBox) throw new Error('missing bounding box');
  expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(rowBox.y);
});
