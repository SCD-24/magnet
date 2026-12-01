import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ApiError } from '../api';
import { baseAppApi, renderApp } from '../test/appHarness';

const USER = {
  id: 'u1',
  username: 'alice',
  email: 'a@x.io',
  emailVerified: true,
  signedUpAt: '2026-01-01',
  status: 'pending',
};
const USER2 = { ...USER, id: 'u2', username: 'bob', email: 'b@x.io', emailVerified: false };
const GONE = { ...USER, id: 'u3', username: 'carol', email: 'c@x.io', status: 'rejected' };

function makeAdmin(pending: unknown[] = [USER], rejected: unknown[] = []) {
  return {
    listUsers: jest
      .fn()
      .mockImplementation((s: string) => Promise.resolve(s === 'pending' ? pending : rejected)),
    fetchDecisions: jest.fn().mockResolvedValue({ decisions: [], nextCursor: null }),
    listFeedback: jest.fn().mockResolvedValue({ reports: [], nextBefore: null }),
    approveUser: jest.fn().mockResolvedValue({ id: 'u1', status: 'approved' }),
    rejectUser: jest.fn().mockResolvedValue({ id: 'u1', status: 'rejected' }),
  };
}

function meApi(isAdmin: boolean) {
  return baseAppApi({
    getMe: jest
      .fn()
      .mockResolvedValue({ userId: 'U', username: 's', defaultAgentId: null, isAdmin }),
    listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
  });
}

async function openMenu() {
  fireEvent.click(await screen.findByRole('button', { name: /Account menu/ }));
}

async function openAdmin(admin: ReturnType<typeof makeAdmin>) {
  renderApp({ api: meApi(true), admin });
  await openMenu();
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Settings' }));
  const nav = await screen.findByRole('navigation', { name: 'Settings' });
  fireEvent.click(within(nav).getByRole('link', { name: 'People' }));
}

describe('Admin page', () => {
  afterEach(() => window.history.pushState({}, '', '/'));

  it('lists feedback under its own heading', async () => {
    const admin = makeAdmin();
    await openAdmin(admin);
    expect(await screen.findByRole('heading', { name: 'Feedback', level: 2 })).toBeInTheDocument();
    expect(await screen.findByText('No feedback yet.')).toBeInTheDocument();
    expect(admin.listFeedback).toHaveBeenCalledWith(undefined);
  });

  it('offers the nav entry to admins and approves', async () => {
    const admin = makeAdmin();
    await openAdmin(admin);
    expect(await screen.findByText('alice (a@x.io)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve alice' }));
    await waitFor(() => expect(admin.approveUser).toHaveBeenCalledWith('u1'));
    await waitFor(() => expect(screen.queryByText('alice (a@x.io)')).toBeNull());
  });

  it('rejects a sign-up through the API', async () => {
    const admin = makeAdmin();
    await openAdmin(admin);
    fireEvent.click(await screen.findByRole('button', { name: 'Reject alice' }));
    await waitFor(() => expect(admin.rejectUser).toHaveBeenCalledWith('u1'));
  });

  it('shows username and email, labels unverified email, never a token name', async () => {
    await openAdmin(makeAdmin([USER, { ...USER2, name: 'Token Name' }]));
    expect(await screen.findByText('alice (a@x.io)')).toBeInTheDocument();
    expect(screen.getByText('bob (b@x.io unverified)')).toBeInTheDocument();
    expect(screen.queryByText(/Token Name/)).toBeNull();
  });

  it('lists rejected users with only an Approve button', async () => {
    const admin = makeAdmin([USER], [GONE]);
    await openAdmin(admin);
    fireEvent.click(await screen.findByRole('tab', { name: 'Rejected' }));
    expect(await screen.findByText('carol (c@x.io)')).toBeInTheDocument();
    expect(admin.listUsers).toHaveBeenCalledWith('rejected');
    expect(screen.queryByRole('button', { name: 'Reject carol' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Approve carol' }));
    await waitFor(() => expect(admin.approveUser).toHaveBeenCalledWith('u3'));
    await waitFor(() => expect(screen.queryByText('carol (c@x.io)')).toBeNull());
  });

  it('disables buttons in flight, announces, focuses the next row, shows the admin note', async () => {
    const admin = makeAdmin([USER, USER2]);
    let done: (v: unknown) => void = () => undefined;
    admin.approveUser.mockReturnValue(new Promise((r) => (done = r)));
    await openAdmin(admin);
    expect(await screen.findByText(/Admins are set in the server configuration/)).toBeVisible();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve alice' }));
    expect(screen.getByRole('button', { name: 'Approve alice' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reject alice' })).toBeDisabled();
    done({ id: 'u1', status: 'approved' });
    const signUps = within(screen.getByRole('region', { name: 'Sign-up requests' }));
    await waitFor(() => expect(signUps.getByRole('status')).toHaveTextContent('Approved alice'));
    expect(screen.getByRole('button', { name: 'Approve bob' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Reject bob' }));
    await waitFor(() => expect(signUps.getByRole('status')).toHaveTextContent('Rejected bob'));
    expect(screen.getByRole('heading', { name: 'Pending' })).toHaveFocus();
  });

  it('shows inline errors for cannot_decide_self and other failures', async () => {
    const admin = makeAdmin();
    admin.approveUser.mockRejectedValueOnce(new ApiError(400, 'validation', 'cannot_decide_self'));
    admin.approveUser.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    await openAdmin(admin);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve alice' }));
    expect(await screen.findByText('You cannot decide your own account.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve alice' }));
    const alert = await screen.findByText('That did not work. Try again.');
    expect(within(alert.parentElement as HTMLElement).getByText('Pending')).toBeTruthy();
  });

  it('shows the account limit and a link to the License page when approve hits the cap', async () => {
    const admin = makeAdmin();
    const body = { error: 'account_cap_reached', code: 'account_cap_reached', max_accounts: 3 };
    admin.approveUser.mockRejectedValueOnce(
      new ApiError(409, 'conflict', 'account_cap_reached', body),
    );
    await openAdmin(admin);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve alice' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('This server is at its limit of 3 accounts.');
    expect(within(alert).getByRole('link', { name: 'License page' })).toHaveAttribute(
      'href',
      '/settings/license',
    );
  });

  it('shows Pending (n) and Rejected tabs and switches between them', async () => {
    const admin = makeAdmin([USER, USER2], [GONE]);
    await openAdmin(admin);
    const pending = await screen.findByRole('tab', { name: 'Pending (2)' });
    expect(pending).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('tab', { name: 'Rejected' }));
    expect(screen.getByRole('tab', { name: 'Rejected' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Approve carol' })).toBeVisible();
    fireEvent.click(await screen.findByRole('tab', { name: 'Pending (2)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve alice' }));
    expect(await screen.findByRole('tab', { name: 'Pending (1)' })).toBeInTheDocument();
    for (const [status] of admin.listUsers.mock.calls)
      expect(['pending', 'rejected']).toContain(status);
  });

  it('shows a calm empty state when no one is pending', async () => {
    await openAdmin(makeAdmin([], []));
    expect(await screen.findByText('No one is waiting for approval.')).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Pending (0)' })).toBeInTheDocument();
  });

  it('styles Approve as primary and Reject as secondary, with a gap list', async () => {
    await openAdmin(makeAdmin());
    expect(await screen.findByRole('button', { name: 'Approve alice' })).toHaveClass(
      'button-primary',
    );
    const reject = screen.getByRole('button', { name: 'Reject alice' });
    expect(reject).not.toHaveClass('button-primary');
    expect(reject.closest('ul')).toHaveClass('people-list');
  });

  it('does not repeat the page heading and keeps the admin note in the description', async () => {
    await openAdmin(makeAdmin());
    await screen.findByText('alice (a@x.io)');
    expect(screen.getAllByRole('heading', { name: 'People' })).toHaveLength(1);
    const note = screen.getByText(/Admins are set in the server configuration/);
    expect(note).toHaveClass('settings-view-description');
    expect(screen.queryByRole('heading', { name: 'Sign-up requests' })).toBeNull();
    expect(screen.getAllByRole('tab')).toHaveLength(2);
  });

  it('focuses the page title when it opens', async () => {
    await openAdmin(makeAdmin());
    expect(await screen.findByRole('heading', { name: 'People', level: 1 })).toHaveFocus();
  });

  it('hides the nav entry from non-admins and shows 403 at /settings/people', async () => {
    const admin = makeAdmin();
    window.history.pushState({}, '', '/settings/people');
    renderApp({ api: meApi(false), admin });
    expect(await screen.findByRole('heading', { name: '403 Forbidden' })).toBeInTheDocument();
    expect(admin.listUsers).not.toHaveBeenCalled();
    const nav = screen.getByRole('navigation', { name: 'Settings' });
    expect(within(nav).queryByRole('link', { name: 'People' })).toBeNull();
  });

  it('opens as People under the settings shell for admins', async () => {
    const admin = makeAdmin();
    await openAdmin(admin);
    expect(await screen.findByRole('heading', { name: 'People', level: 1 })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/settings/people');
    const nav = screen.getByRole('navigation', { name: 'Settings' });
    expect(within(nav).getByRole('link', { name: 'People' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('has no Admin menu entry for non-admins', async () => {
    window.history.pushState({}, '', '/');
    renderApp({ api: meApi(false), admin: makeAdmin() });
    await openMenu();
    expect(screen.queryByRole('menuitem', { name: 'Admin' })).toBeNull();
  });

  it('shows the 403 page when the API answers 403', async () => {
    const admin = makeAdmin();
    admin.listUsers.mockRejectedValue(new ApiError(403, 'unknown'));
    window.history.pushState({}, '', '/settings/people');
    renderApp({ api: meApi(true), admin });
    expect(await screen.findByRole('heading', { name: '403 Forbidden' })).toBeInTheDocument();
  });
});
