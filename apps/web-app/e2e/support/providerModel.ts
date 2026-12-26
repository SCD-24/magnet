import type { Locator, Page } from '@playwright/test';

export async function pickProviderModel(
  page: Page,
  scope: Locator,
  provider: string,
  model: string,
): Promise<void> {
  await scope.getByRole('combobox', { name: 'Provider' }).click();
  await page.getByRole('option', { name: provider, exact: true }).click();
  await scope.getByRole('combobox', { name: 'Model' }).click();
  await page.getByRole('option').filter({ hasText: model }).first().click();
}
