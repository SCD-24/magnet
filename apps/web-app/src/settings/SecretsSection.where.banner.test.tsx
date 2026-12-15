import { screen, within } from '@testing-library/react';
import { SET, answer, setup, shared } from './whereTestKit';

const withheld = (over: Record<string, unknown> = {}) =>
  shared({ state: 'withheld_shared_computer', rootNow: true, ...over });
const secret = (n: number) => ({
  ...SET,
  id: `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`,
  name: `token-${String(n)}`,
});
const bodyFor = (rows: Array<{ id: string }>, states: Array<Record<string, unknown>>) => ({
  secrets: rows.map((row, i) => ({
    id: row.id,
    secretState: 'ok',
    computers: [states[i] ?? shared()],
  })),
});
const banner = () => screen.queryByText(/off on your shared computer|are off on your shared/);

describe('Section banner: secrets off on the shared computer', () => {
  it('names the one secret, between the heading and the list', async () => {
    await setup(answer([withheld()]));
    const text = screen.getByText(
      "github-token is off on your shared computer. Its checked agents can't use it there. Each affected secret is marked below with ways to fix it.",
    );
    expect(text.closest('p')).toHaveClass('where-warning');
    expect(within(text).getByText('Warning:', { exact: false })).toHaveClass('visually-hidden');
    expect(text.closest('[role="alert"], [aria-live]')).toBeNull();
    const list = screen.getByRole('list', { name: 'Secrets' });
    expect(text.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      screen.getByRole('heading', { name: 'Secrets' }).compareDocumentPosition(text) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('names two secrets with "and"', async () => {
    const rows = [secret(1), secret(2)];
    await setup(bodyFor(rows, [withheld(), withheld()]), { rows });
    expect(
      screen.getByText(
        "2 secrets are off on your shared computer: token-1 and token-2. Their checked agents can't use them there. Each is marked below with ways to fix it.",
      ),
    ).toBeInTheDocument();
  });

  it('names two and counts the rest for several secrets', async () => {
    const rows = [secret(1), secret(2), secret(3), secret(4)];
    await setup(bodyFor(rows, [withheld(), withheld(), withheld(), withheld()]), { rows });
    expect(
      screen.getByText(
        "4 secrets are off on your shared computer: token-1, token-2 and 2 more. Their checked agents can't use them there. Each is marked below with ways to fix it.",
      ),
    ).toBeInTheDocument();
  });

  it('counts only the withheld secrets', async () => {
    const rows = [secret(1), secret(2), secret(3)];
    await setup(bodyFor(rows, [shared(), withheld(), shared({ state: 'needs_window' })]), { rows });
    expect(screen.getByText(/^token-2 is off on your shared computer\./)).toBeInTheDocument();
  });

  it('is absent when nothing is withheld', async () => {
    await setup(answer([shared()]));
    expect(banner()).toBeNull();
  });

  it('is absent when the read failed, and the failure is still shown', async () => {
    await setup(new Error('down'));
    expect(banner()).toBeNull();
    expect(screen.getByText("Couldn't check where your secrets work.")).toBeInTheDocument();
  });
});
