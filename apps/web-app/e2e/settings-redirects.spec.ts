import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';

interface Moved {
  old: string;
  path: string;
  label: string;
}

const PAGES: Moved[] = [
  { old: '/system', path: '/settings/agent-guidance', label: 'Agent guidance' },
  { old: '/computer', path: '/settings/shared-computer', label: 'Shared computer' },
  { old: '/admin', path: '/settings/people', label: 'People' },
  { old: '/agents', path: '/settings/agents', label: 'Agents' },
  { old: '/skills', path: '/settings/skills', label: 'Skills' },
  { old: '/tools', path: '/settings/tools', label: 'Tools' },
  { old: '/connections', path: '/settings/connections', label: 'Connections' },
  { old: '/brain', path: '/settings/lessons', label: 'Lessons' },
  { old: '/settings', path: '/settings/account', label: 'Account' },
];

const HASHES: Array<{ hash: string; path: string; label: string }> = [
  { hash: 'account', path: '/settings/account', label: 'Account' },
  { hash: 'appearance', path: '/settings/appearance', label: 'Appearance' },
  { hash: 'about', path: '/settings/about', label: 'About' },
  { hash: 'web-search', path: '/settings/account', label: 'Account' },
  { hash: 'model-providers', path: '/settings/account', label: 'Account' },
  { hash: 'appearance-theme', path: '/settings/appearance', label: 'Appearance' },
  { hash: 'about-update', path: '/settings/about', label: 'About' },
];

const QUERY = '?from=bookmark&n=2';
const FRAGMENT = '#kept';

function here(page: Page): string {
  const url = new URL(page.url());
  return url.pathname + url.search + url.hash;
}

async function visit(page: Page, address: string): Promise<void> {
  await signIn(page);
  await page.goto(address);
}

async function expectLanded(page: Page, address: string, label: string): Promise<void> {
  await expect.poll(() => here(page)).toBe(address);
  const nav = page.getByRole('navigation', { name: 'Settings' });
  await expect(nav).toBeVisible();
  if (label !== 'People') {
    await expect(nav.getByRole('link', { name: label, exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
  }
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

test.describe('old page addresses', () => {
  for (const { old, path, label } of PAGES) {
    test(`${old} redirects to ${path}`, async ({ page }) => {
      const errors = collectPageErrors(page);
      await visit(page, old);
      await expectLanded(page, path, label);
      expect(errors).toEqual([]);
    });

    test(`${old} keeps its query and hash on the way to ${path}`, async ({ page }) => {
      const errors = collectPageErrors(page);
      await visit(page, `${old}${QUERY}${FRAGMENT}`);
      await expectLanded(page, `${path}${QUERY}${FRAGMENT}`, label);
      expect(errors).toEqual([]);
    });
  }

  test('the redirect adds no history entry, so Back leaves the old address behind', async ({
    page,
  }) => {
    await signIn(page);
    await page.goto('/skills');
    await expectLanded(page, '/settings/skills', 'Skills');
    await page.goBack();
    await expect.poll(() => here(page)).toBe('/');
  });
});

test.describe('/settings with a tab or row in the hash', () => {
  for (const { hash, path, label } of HASHES) {
    test(`/settings#${hash} opens ${path}#${hash}`, async ({ page }) => {
      const errors = collectPageErrors(page);
      await visit(page, `/settings#${hash}`);
      await expectLanded(page, `${path}#${hash}`, label);
      expect(errors).toEqual([]);
    });

    test(`/settings${QUERY}#${hash} keeps the query and the hash`, async ({ page }) => {
      await visit(page, `/settings${QUERY}#${hash}`);
      await expectLanded(page, `${path}${QUERY}#${hash}`, label);
    });
  }
});
