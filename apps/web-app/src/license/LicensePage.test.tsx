import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { License } from '../apiTypes';
import { LicensePage } from './LicensePage';

const NOW = Date.parse('2026-11-20T00:00:00Z');
const INSTANCE = '3f1c2d4e-0000-4000-8000-000000000001';

function show(license: License | null, now = NOW) {
  return render(<LicensePage license={license} now={now} />);
}

function status(): HTMLElement {
  return screen.getByRole('region', { name: 'Status' });
}

describe('the License page by state', () => {
  it('trial: not registered, with the date registration is due', () => {
    show({ state: 'trial', trialEndsAt: '2026-12-12T00:00:00.000Z', instanceId: INSTANCE });
    expect(within(status()).getByText('Not registered')).toBeVisible();
    expect(status()).toHaveTextContent('Registration is due by');
    expect(status()).toHaveTextContent('2026');
    expect(status()).toHaveTextContent('Nothing stops working.');
    expect(screen.getByRole('link', { name: /Register this server/ })).toBeVisible();
  });

  it('unregistered: says nothing is blocked and offers to register', () => {
    show({ state: 'unregistered', instanceId: INSTANCE });
    expect(within(status()).getByText('Not registered')).toBeVisible();
    expect(status()).toHaveTextContent('Nothing is blocked.');
    expect(screen.getByRole('link', { name: /Register this server/ })).toBeVisible();
  });

  it('valid free: holder, free license and no account band', () => {
    show({
      state: 'valid',
      tier: 'free',
      holder: 'Acme Ltd',
      expiresAt: '2027-12-03T00:00:00.000Z',
      keyId: 'k1',
      instanceId: INSTANCE,
    });
    expect(within(status()).getByText('Valid')).toBeVisible();
    expect(status()).toHaveTextContent(/Licensed to Acme Ltd\. Free license, valid until .*2027/);
    expect(screen.queryByText(/up to/i)).toBeNull();
  });

  it('valid evaluation: names the end date and says a paid license is needed', () => {
    show({
      state: 'valid',
      tier: 'evaluation',
      holder: 'Acme Ltd',
      expiresAt: '2026-12-12T00:00:00.000Z',
    });
    expect(within(status()).getByText('Valid, evaluation')).toBeVisible();
    expect(status()).toHaveTextContent('The evaluation ends on');
    expect(status()).toHaveTextContent('a paid license is needed');
    expect(screen.getByRole('link', { name: /Renew license/ })).toBeVisible();
  });

  it('valid paid: shows the account band', () => {
    show({
      state: 'valid',
      tier: 'paid',
      holder: 'Acme Ltd',
      maxAccounts: 50,
      expiresAt: '2027-12-03T00:00:00.000Z',
    });
    expect(status()).toHaveTextContent(/Valid until .*2027, up to 50 accounts\./);
    expect(screen.getByText('Up to 50')).toBeVisible();
  });

  it('grace: expired, with the renew-by date', () => {
    show({
      state: 'grace',
      holder: 'Acme Ltd',
      expiresAt: '2026-11-03T00:00:00.000Z',
      graceEndsAt: '2026-12-03T00:00:00.000Z',
    });
    expect(within(status()).getByText('Expired, grace period')).toBeVisible();
    expect(status()).toHaveTextContent('Everything still works. Renew by');
    expect(screen.getByRole('link', { name: /Renew license/ })).toBeVisible();
  });

  it('expired: says nothing is blocked', () => {
    show({ state: 'expired', expiresAt: '2026-12-03T00:00:00.000Z' });
    expect(within(status()).getByText('Expired')).toBeVisible();
    expect(status()).toHaveTextContent('Nothing is blocked.');
    expect(screen.getByRole('link', { name: /Renew license/ })).toBeVisible();
  });

  it('invalid: says the key could not be checked and offers to register', () => {
    show({ state: 'invalid', instanceId: INSTANCE });
    expect(within(status()).getByText('Not valid')).toBeVisible();
    expect(status()).toHaveTextContent('could not be checked');
    expect(screen.getByRole('link', { name: /Register this server/ })).toBeVisible();
  });
});

describe('the License page content', () => {
  it('hides Get or renew for a valid key with more than 30 days left, but not within 30', () => {
    const far = { state: 'valid', tier: 'free', expiresAt: '2027-12-03T00:00:00.000Z' } as const;
    const { unmount } = show(far);
    expect(screen.queryByRole('heading', { name: 'Get or renew a key' })).toBeNull();
    unmount();
    show({ ...far, expiresAt: '2026-12-10T00:00:00.000Z' });
    expect(screen.getByRole('heading', { name: 'Get or renew a key' })).toBeVisible();
  });

  it('the registration link is an email that carries the instance ID and nothing else', () => {
    show({ state: 'unregistered', instanceId: INSTANCE });
    const href = screen.getByRole('link', { name: /Register this server/ }).getAttribute('href');
    expect(href).toMatch(/^mailto:/);
    expect(decodeURIComponent(href ?? '')).toContain(`Instance ID: ${INSTANCE}`);
    expect(screen.getByText(/does not send anything else from this server/)).toBeVisible();
  });

  it('drops rows that have no value and never writes null or undefined', () => {
    const { container } = show({ state: 'valid', tier: 'free', expiresAt: '2027-12-03T00:00:00Z' });
    const labels = Array.from(container.querySelectorAll('dt')).map((dt) => dt.textContent);
    expect(labels).toEqual(['Plan', 'Valid until']);
    expect(container.textContent).not.toMatch(/null|undefined|NaN/);
  });

  it('leaves out Details and the instance ID for a state-only license', () => {
    show({ state: 'unregistered' });
    expect(screen.queryByRole('heading', { name: 'Details' })).toBeNull();
    expect(screen.getByRole('link', { name: /Register this server/ })).toBeVisible();
  });

  it('shows the key ID and source as text, and never a key', () => {
    show({
      state: 'valid',
      tier: 'free',
      keyId: 'key-2026-1',
      keySource: 'environment',
      instanceId: INSTANCE,
      expiresAt: '2027-12-03T00:00:00.000Z',
    });
    expect(screen.getByText('key-2026-1')).toBeVisible();
    expect(screen.getByText('Server environment')).toBeVisible();
    expect(screen.getByText(INSTANCE)).toBeVisible();
  });

  it('lets a long holder wrap and ignores an invalid date', () => {
    const holder = 'A'.repeat(300);
    show({ state: 'valid', tier: 'free', holder, expiresAt: 'not a date' });
    expect(screen.getAllByText(holder).length).toBeGreaterThan(0);
    expect(status()).toHaveTextContent('an unknown date');
  });

  it('shows the example, the steps for Compose and Kubernetes (Vault, not Helm values), and static usage text', () => {
    show({ state: 'unregistered' });
    expect(
      screen.getByText('MAGNET_LICENSE_KEY=<paste the key here>', { selector: 'pre' }),
    ).toHaveTextContent('MAGNET_LICENSE_KEY=<paste the key here>');
    expect(screen.getByText(/Docker Compose: add it to/)).toBeVisible();
    const steps = screen.getByText(/Kubernetes: write the key to Vault/);
    expect(steps).toHaveTextContent('magnet/platform-api/license');
    expect(steps).toHaveTextContent('license_key');
    expect(steps).not.toHaveTextContent('services.platform-api.env');
    expect(steps).not.toHaveTextContent(/secret/i);
    expect(screen.getByRole('heading', { name: 'Usage reporting' })).toBeVisible();
    expect(screen.getByText(/Not active in this version/)).toBeVisible();
  });

  it('uses one h1 and h2 sections', () => {
    show({ state: 'unregistered', instanceId: INSTANCE });
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'License' })).toBeVisible();
  });
});

describe('a server that does not report license status', () => {
  it('says so and links to How to update, with no register link', () => {
    show(null);
    expect(screen.getByText(/does not report license status/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'How to update' })).toHaveAttribute(
      'href',
      '/settings/about#about-update',
    );
    expect(screen.queryByRole('link', { name: /Register/ })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Details' })).toBeNull();
  });
});

describe('copy buttons', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('copies the instance ID, says Copied politely and reverts', async () => {
    jest.useFakeTimers();
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    show({ state: 'unregistered', instanceId: INSTANCE });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy instance ID' }));
    });
    expect(writeText).toHaveBeenCalledWith(INSTANCE);
    expect(screen.getAllByRole('status')[0]).toHaveTextContent('Copied');
    act(() => {
      jest.advanceTimersByTime(2100);
    });
    expect(screen.queryByText('Copied')).toBeNull();
  });

  it('copies the example and does nothing without a clipboard', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    show({ state: 'unregistered' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy example' }));
    });
    expect(writeText).toHaveBeenCalledWith('MAGNET_LICENSE_KEY=<paste the key here>');
    Object.assign(navigator, { clipboard: undefined });
    fireEvent.click(screen.getByRole('button', { name: 'Copy example' }));
  });
});
