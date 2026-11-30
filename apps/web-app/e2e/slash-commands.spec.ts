import { expect, test, type Locator, type Page } from '@playwright/test';
import { signIn } from './support/a11y';
import { MOCK_URL } from './support/visual';

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  const seeded = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'three' } });
  expect(seeded.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

/** The texts of every POST /v1/messages the page makes from now on. */
function recordPosts(page: Page): string[] {
  const posts: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST' || !request.url().endsWith('/v1/messages')) return;
    posts.push((request.postDataJSON() as { text: string }).text);
  });
  return posts;
}

const box = (page: Page): Locator => page.getByRole('textbox', { name: 'Message' });
const commandList = (page: Page): Locator => page.getByRole('listbox', { name: 'Commands' });
const option = (page: Page, name: string): Locator =>
  commandList(page).getByRole('option', { name: new RegExp(`^/${name}\\b`) });
const notice = (page: Page, title: string | RegExp): Locator =>
  page.getByRole('group', { name: title });
const panelSection = (page: Page, section: string): Locator =>
  page.locator(`[data-panel-section='${section}']`);

/**
 * Sends composer text with Enter. The trailing space (trimmed on send) closes the command and
 * mention popups, so neither takes the Enter.
 */
async function send(page: Page, text: string): Promise<void> {
  await box(page).fill(`${text} `);
  await box(page).press('Enter');
}

async function openRoom(page: Page): Promise<void> {
  await signIn(page);
  await page
    .getByRole('list', { name: 'Rooms' })
    .getByRole('button', { name: /Launch plan/ })
    .click();
  await expect(page.getByRole('region', { name: 'Room Launch plan' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Members, 2' })).toBeVisible();
}

/** Opens the popup, filters it, closes it with Escape and picks a command with the keyboard. */
async function usePopup(page: Page, offered: string, hidden: string): Promise<void> {
  await box(page).pressSequentially('/');
  await expect(option(page, 'help')).toHaveAttribute('aria-selected', 'true');
  await expect(option(page, offered)).toBeAttached();
  await expect(option(page, hidden)).toHaveCount(0);
  await box(page).pressSequentially('mem');
  await expect(option(page, 'memory')).toBeVisible();
  await expect(option(page, 'help')).toHaveCount(0);
  await box(page).press('Escape');
  await expect(commandList(page)).toHaveCount(0);
  await box(page).fill('');
  await box(page).pressSequentially('/ke');
  await box(page).press('Enter');
  await expect(notice(page, 'Keyboard shortcuts')).toContainText('Quick switcher');
  await expect(box(page)).toHaveValue('');
}

/** An unknown command is reported and kept; '//' posts the text with one '/'. */
async function unknownAndEscape(page: Page, posts: string[]): Promise<void> {
  await send(page, '/bogus');
  await expect(notice(page, 'Unknown command /bogus - type /help')).toBeVisible();
  await expect(box(page)).toHaveValue('/bogus ');
  expect(posts).toEqual([]);
  await send(page, '//bogus is literal');
  await expect(page.locator('.turn-user')).toContainText('/bogus is literal');
  expect(posts).toEqual(['/bogus is literal']);
}

test.describe('slash commands in a 1:1 chat', () => {
  test('popup, an unknown command and the // escape', async ({ page }) => {
    const posts = recordPosts(page);
    await signIn(page);
    await usePopup(page, 'new', 'members');
    await send(page, '/members');
    await expect(notice(page, 'Unknown command /members - type /help')).toBeVisible();
    await unknownAndEscape(page, posts);
  });

  test('runs a chat, an agent and an app command without posting', async ({ page }) => {
    const posts = recordPosts(page);
    await signIn(page);
    await send(page, '/help');
    await expect(notice(page, 'Commands')).toContainText('Start a new chat');
    await send(page, '/memory add Likes tea');
    await expect(notice(page, /^Memory added to @/)).toContainText('Likes tea');
    await send(page, '/memory');
    await expect(notice(page, /^Memories of @/)).toContainText('1. Likes tea');
    await send(page, '/theme dark');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(notice(page, 'Theme set to dark')).toBeVisible();
    expect(posts).toEqual([]);
  });

  test('opens each panel section, and shared files', async ({ page }) => {
    await signIn(page);
    const sections = [
      ['/skills', 'skills'],
      ['/tools', 'connections'],
      ['/permissions', 'permissions'],
      ['/delegates', 'delegates'],
      ['/profile', 'profile'],
    ] as const;
    for (const [command, section] of sections) {
      await send(page, command);
      await expect(panelSection(page, section)).toBeFocused();
    }
    await send(page, '/files');
    await expect(page.getByRole('heading', { name: 'Shared files' })).toBeVisible();
  });
});

test.describe('slash commands in a room', () => {
  test('popup, an unknown command and the // escape', async ({ page }) => {
    const posts = recordPosts(page);
    await openRoom(page);
    await usePopup(page, 'members', 'new');
    await unknownAndEscape(page, posts);
  });

  test('runs chat, room and app commands; the member list follows', async ({ page }) => {
    const posts = recordPosts(page);
    await openRoom(page);
    await send(page, '/help');
    await expect(notice(page, 'Commands')).toContainText('Add an agent to this room');
    await send(page, '/members');
    await expect(notice(page, 'Members (2)')).toContainText('@second-bot');
    await send(page, '/invite @qa-bot');
    await expect(page.getByRole('button', { name: 'Members, 3' })).toBeVisible();
    // Typed as a user would: the first Enter completes the member's mention, the second runs.
    await box(page).pressSequentially('/remove @qa-bot');
    await box(page).press('Enter');
    await box(page).press('Enter');
    await notice(page, 'Remove @qa-bot from this room?')
      .getByRole('button', { name: 'Remove @qa-bot' })
      .click();
    await expect(page.getByRole('button', { name: 'Members, 2' })).toBeVisible();
    await send(page, '/theme dark');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(posts).toEqual([]);
  });

  test("an agent command opens that member's panel", async ({ page }) => {
    await openRoom(page);
    await send(page, '/delegates @second-bot');
    await expect(page.getByRole('region', { name: 'Conversation with @second-bot' })).toBeVisible();
    await expect(panelSection(page, 'delegates')).toBeFocused();
  });

  test('/files opens shared files from a room', async ({ page }) => {
    await openRoom(page);
    await send(page, '/files');
    await expect(page.getByRole('heading', { name: 'Shared files' })).toBeVisible();
  });
});
