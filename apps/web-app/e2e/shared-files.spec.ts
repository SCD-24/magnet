import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { AGENT_HANDLE, MOCK_URL } from './support/visual';
import {
  collectPageErrors,
  expectNoSeriousViolations,
  signInWithStream,
  type PushEvent,
} from './support/a11y';

const EMPTY_TEXT = 'Files your agents share show up here';
const NARROW = { width: 390, height: 844 };

interface Seed {
  path: string;
  content?: string;
  actor?: 'user' | 'agent';
}

async function seedFiles(request: APIRequestContext, files: Seed[]): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/shared-files`, { data: { files } });
  expect(response.ok()).toBe(true);
}

async function openView(page: Page): Promise<PushEvent> {
  const push = await signInWithStream(page);
  await page.getByRole('button', { name: 'Shared files' }).first().click();
  await expect(page.getByRole('heading', { name: 'Shared files', level: 1 })).toBeVisible();
  return push;
}

async function openFolderByKeyboard(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^notes/ }).focus();
  await page.keyboard.press('Enter');
}

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test('shows an empty state with an upload button', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openView(page);
  await expect(page.getByText(EMPTY_TEXT)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Upload files' })).toBeVisible();
  await expectNoSeriousViolations(page, '[data-testid="shared-files"]');
  expect(errors).toEqual([]);
});

test('lists files in an accessible table and browses folders by keyboard', async ({
  page,
  request,
}) => {
  await seedFiles(request, [
    { path: 'report.txt', actor: 'agent' },
    { path: 'notes/todo.txt', actor: 'user' },
  ]);
  await openView(page);
  const table = page.getByRole('table');
  for (const name of ['Name', 'Size', 'Last changed', 'Changed by']) {
    await expect(table.getByRole('columnheader', { name })).toBeVisible();
  }
  const report = table.getByRole('row', { name: /report\.txt/ });
  await expect(report).toContainText(`@${AGENT_HANDLE}`);
  await expect(table.getByRole('row', { name: /notes/ })).toContainText('1 file');
  await openFolderByKeyboard(page);
  const crumbs = page.getByRole('navigation', { name: 'Folder path' });
  await expect(crumbs.locator('[aria-current="page"]')).toHaveText('notes');
  const todo = page.getByRole('row', { name: /todo\.txt/ });
  await expect(todo).toContainText('You');
  await crumbs.getByRole('button').first().click();
  await expect(page.getByRole('row', { name: /report\.txt/ })).toBeVisible();
  await expectNoSeriousViolations(page, '[data-testid="shared-files"]');
});

test('downloads a file from the row menu', async ({ page, request }) => {
  await seedFiles(request, [{ path: 'report.txt', content: 'hello' }]);
  await openView(page);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'More actions for report.txt' }).click();
  await page.getByRole('menuitem', { name: 'Download' }).click();
  expect((await download).suggestedFilename()).toBe('report.txt');
});

test('drives the row menu by keyboard', async ({ page, request }) => {
  await seedFiles(request, [{ path: 'report.txt' }]);
  await openView(page);
  const trigger = page.getByRole('button', { name: 'More actions for report.txt' });
  await expect(page.getByRole('button', { name: /^Download/ })).toHaveCount(0);
  await trigger.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: 'Actions for report.txt' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Open', 'Download', 'Move', 'Delete']);
  await expect(menu.getByRole('menuitem', { name: 'Open' })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(menu.getByRole('menuitem', { name: 'Delete' })).toBeFocused();
  await expectNoSeriousViolations(page, '[data-testid="shared-files"]');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Space');
  await expect(menu).toBeVisible();
});

test('uploads through the button with progress and refreshes the list', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openView(page);
  await page.getByTestId('files-input').setInputFiles({
    name: 'upload.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('some bytes'),
  });
  const uploads = page.getByRole('list', { name: 'Uploads' });
  await expect(uploads.getByText('Uploaded')).toBeVisible();
  await expect(
    uploads.getByRole('progressbar', { name: 'Upload progress for upload.txt' }),
  ).toBeVisible();
  const row = page.getByRole('row', { name: /upload\.txt/ });
  await expect(row).toContainText('You');
  await expect(page.getByText(EMPTY_TEXT)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('offers Replace when the file already exists', async ({ page, request }) => {
  await seedFiles(request, [{ path: 'dup.txt', content: 'old' }]);
  await openView(page);
  await page.getByTestId('files-input').setInputFiles({
    name: 'dup.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('new content'),
  });
  const uploads = page.getByRole('list', { name: 'Uploads' });
  await expect(uploads.getByRole('alert')).toBeVisible();
  await uploads.getByRole('button', { name: 'Replace dup.txt' }).click();
  await expect(uploads.getByText('Uploaded')).toBeVisible();
});

test('updates live when a shared_file event arrives', async ({ page, request }) => {
  const push = await openView(page);
  await expect(page.getByText(EMPTY_TEXT)).toBeVisible();
  await seedFiles(request, [{ path: 'fresh.txt', actor: 'agent' }]);
  push({ id: 'evt-shared-1', type: 'shared_file.created', payload: { path: 'fresh.txt' } });
  await expect(page.getByRole('row', { name: /fresh\.txt/ })).toBeVisible();
});

test('creates a folder, moves a file into it and deletes it', async ({ page, request }) => {
  const errors = collectPageErrors(page);
  await seedFiles(request, [{ path: 'report.txt', actor: 'user' }]);
  await openView(page);
  await page.getByRole('button', { name: 'New folder' }).click();
  await page.getByLabel('Folder name').fill('archive');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('button', { name: /^archive/ })).toBeVisible();

  await page.getByRole('button', { name: 'More actions for report.txt' }).click();
  await page.getByRole('menuitem', { name: 'Move' }).click();
  await page.getByRole('radio', { name: /^archive/ }).check();
  await page.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(page.getByText('report.txt moved to archive')).toBeVisible();

  await page.getByRole('button', { name: /^archive/ }).click();
  await page.getByRole('button', { name: 'More actions for report.txt' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('report.txt deleted')).toBeVisible();
  expect(errors).toEqual([]);
});

test.describe('multi-select', () => {
  const SEEDS: Seed[] = [
    { path: 'report.txt', actor: 'user' },
    { path: 'notes/todo.txt', actor: 'user' },
    { path: 'notes/ideas.txt', actor: 'user' },
    { path: 'keep.txt', actor: 'user' },
  ];

  test('selects by keyboard and deletes a file and a folder in one go', async ({
    page,
    request,
  }) => {
    const errors = collectPageErrors(page);
    await seedFiles(request, SEEDS);
    await openView(page);
    await page.keyboard.press('Control+a');
    await expect(page.getByText('3 selected')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByText(/selected$/)).toHaveCount(0);

    await page.getByRole('checkbox', { name: 'Select report.txt' }).focus();
    await page.keyboard.press('Space');
    await page.getByRole('checkbox', { name: 'Select notes' }).click();
    const all = page.getByRole('checkbox', { name: 'Select all in Shared files' });
    await expect(all).toHaveAttribute('aria-checked', 'mixed');
    await expectNoSeriousViolations(page, '[data-testid="shared-files"]');

    await page.getByRole('button', { name: 'Delete 2 items' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete 2 items?' });
    await expect(dialog).toContainText('1 file and 1 folder: 3 files in all');
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByText('2 items deleted')).toBeVisible();
    await expect(page.getByRole('row', { name: /report\.txt|notes/ })).toHaveCount(0);
    await expect(page.getByRole('row', { name: /keep\.txt/ })).toBeVisible();
    await expect(
      page
        .getByRole('row', { name: /keep\.txt/ })
        .getByRole('button', { name: 'More actions for keep.txt' }),
    ).toBeFocused();
    expect(errors).toEqual([]);
  });

  test('lists a file that changed meanwhile and deletes the rest', async ({ page, request }) => {
    await seedFiles(request, SEEDS);
    await openView(page);
    await page.getByRole('checkbox', { name: 'Select notes' }).click();
    await page.getByRole('checkbox', { name: 'Select report.txt' }).click();
    await seedFiles(request, [{ path: 'report.txt', content: 'newer' }]);
    await page.getByRole('button', { name: 'Delete 2 items' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete 2 items?' });
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(dialog.getByRole('list', { name: 'Not deleted' })).toHaveText(
      'report.txt: changed since you opened the list',
    );
    await expect(dialog.getByRole('alert')).toContainText('Deleted 2 files. 1 are left.');
    await expectNoSeriousViolations(page, '[role="dialog"]');
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await expect(page.getByRole('row', { name: /report\.txt/ })).toBeVisible();
    await expect(page.getByRole('row', { name: /notes/ })).toHaveCount(0);
    await expect(page.getByText('1 selected')).toBeVisible();
  });
});

test('keeps name and agent visible on a narrow screen', async ({ page, request }) => {
  await seedFiles(request, [{ path: 'report.txt', actor: 'agent' }]);
  await openView(page);
  await page.setViewportSize(NARROW);
  const row = page.getByRole('row', { name: /report\.txt/ });
  await expect(row.locator('.files-file-name')).toBeVisible();
  await expect(row.locator('.files-by')).toBeVisible();
  await row.getByRole('checkbox', { name: 'Select report.txt' }).click();
  await expect(page.getByRole('button', { name: 'Delete 1 item' })).toBeVisible();
  await expect(page.locator('.files-table th.files-size')).toBeHidden();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);
});

test.describe('file viewer', () => {
  const VIEWER = 'section.file-view';

  test('opens a text file from the list, edits, saves and keeps it after a reload', async ({
    page,
    request,
  }) => {
    const errors = collectPageErrors(page);
    await seedFiles(request, [{ path: 'notes/todo.txt', content: 'buy milk', actor: 'user' }]);
    await openView(page);
    await openFolderByKeyboard(page);
    await page.getByRole('button', { name: 'todo.txt', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'todo.txt', level: 1 })).toBeVisible();
    await expect(page).toHaveURL(/\/shared\?file=notes%2Ftodo\.txt$/);
    await expect(page.getByRole('region', { name: 'Contents of todo.txt' })).toHaveText('buy milk');
    await expectNoSeriousViolations(page, VIEWER);
    await page.getByRole('button', { name: 'Edit' }).click();
    const box = page.getByRole('textbox', { name: 'Contents of todo.txt' });
    await box.fill('buy milk\nand bread');
    await expectNoSeriousViolations(page, VIEWER);
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible();
    const contents = page.getByRole('region', { name: 'Contents of todo.txt' });
    await expect(contents).toHaveText('buy milk\nand bread');
    await page.reload();
    await expect(contents).toHaveText('buy milk\nand bread');
    await page.getByRole('button', { name: 'Back to files' }).click();
    await expect(page.getByRole('row', { name: /todo\.txt/ })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Folder path' })).toContainText('notes');
    expect(errors).toEqual([]);
  });

  test('opens a markdown file from the row menu and toggles its source', async ({
    page,
    request,
  }) => {
    await seedFiles(request, [{ path: 'README.md', content: '# Plan\n\n- step one' }]);
    await openView(page);
    await page.getByRole('button', { name: 'More actions for README.md' }).click();
    await page.getByRole('menuitem', { name: 'Open' }).click();
    const viewer = page.locator(VIEWER);
    await expect(viewer.getByRole('heading', { name: 'Plan', exact: true })).toBeVisible();
    await expect(viewer.getByRole('listitem')).toHaveText('step one');
    await expectNoSeriousViolations(page, VIEWER);
    await page.getByRole('button', { name: 'Source' }).click();
    await expect(page.getByRole('region', { name: 'Contents of README.md' })).toContainText(
      '# Plan',
    );
    await expect(viewer.getByRole('heading', { name: 'Plan', exact: true })).toHaveCount(0);
    await page.goBack();
    await expect(page.getByRole('row', { name: /README\.md/ })).toBeVisible();
  });

  test('asks before browser back drops unsaved edits', async ({ page, request }) => {
    await seedFiles(request, [{ path: 'notes/todo.txt', content: 'buy milk' }]);
    await openView(page);
    await openFolderByKeyboard(page);
    await page.getByRole('button', { name: 'todo.txt', exact: true }).click();
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('textbox', { name: 'Contents of todo.txt' }).fill('draft');
    await page.goBack();
    const dialog = page.getByRole('dialog', { name: 'Discard your changes?' });
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/\/shared\?file=notes%2Ftodo\.txt$/);
    await dialog.getByRole('button', { name: 'Discard' }).click();
    await expect(page.getByRole('row', { name: /todo\.txt/ })).toBeVisible();
    await expect(page).toHaveURL(/\/shared$/);
    await page.goBack();
    await expect(page).not.toHaveURL(/file=/);
  });

  test('shows the conflict notice when the file changed after it was opened', async ({
    page,
    request,
  }) => {
    await seedFiles(request, [{ path: 'plan.txt', content: 'first' }]);
    await openView(page);
    await page.getByRole('button', { name: 'plan.txt', exact: true }).click();
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('textbox', { name: 'Contents of plan.txt' }).fill('mine');
    await seedFiles(request, [{ path: 'plan.txt', content: 'theirs' }]);
    await page.keyboard.press('Control+s');
    const notice = page.getByRole('alert').filter({ hasText: 'This file changed since you' });
    await expect(notice).toBeVisible();
    await expect(notice.getByRole('button', { name: 'Copy my text' })).toBeVisible();
    await expectNoSeriousViolations(page, VIEWER);
    await notice.getByRole('button', { name: 'Reload latest' }).click();
    await expect(page.getByRole('region', { name: 'Contents of plan.txt' })).toHaveText('theirs');
  });

  test('fits a narrow screen', async ({ page, request }) => {
    await seedFiles(request, [{ path: 'README.md', content: '# Plan\n\nSome words.' }]);
    await openView(page);
    await page.setViewportSize(NARROW);
    await page.getByRole('button', { name: 'README.md', exact: true }).click();
    await page.getByRole('button', { name: 'Edit' }).click();
    await expect(page.getByRole('textbox', { name: 'Contents of README.md' })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
  });
});
