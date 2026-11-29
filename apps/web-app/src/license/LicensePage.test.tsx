import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { License } from '../apiTypes';
import { LicensePage } from './LicensePage';

const INSTANCE = '3f1c2d4e-0000-4000-8000-000000000001';
const SERVER = 'https://license.example';
const EXPIRES = '2026-12-03T00:00:00.000Z';
const UNREGISTERED: License = {
  state: 'unregistered',
  licenseServerUrl: SERVER,
  instanceId: INSTANCE,
  keySource: 'none',
};
const ACTIVE: License = {
  state: 'active',
  tier: 'team',
  maxAccounts: 50,
  expiresAt: EXPIRES,
  lastRenewalOk: true,
  licenseServerUrl: SERVER,
  keySource: 'settings',
};

function show(license: License | null) {
  return render(<LicensePage license={license} />);
}

function status(): HTMLElement {
  return screen.getByRole('region', { name: 'Status' });
}

const registerLink = (name: RegExp = /Register this server/): HTMLElement =>
  screen.getByRole('link', { name });

describe('the License page by state', () => {
  it('unregistered: limited to the admin account, with a Register link', () => {
    show(UNREGISTERED);
    expect(within(status()).getByText('Not registered')).toBeVisible();
    expect(status()).toHaveTextContent('limited to 1 account (only the admin)');
    expect(registerLink()).toHaveAttribute('href', `${SERVER}/register`);
  });

  it('unregistered with no license server: says so, names the variable, no link', () => {
    show({ ...UNREGISTERED, licenseServerUrl: undefined });
    expect(screen.getByText(/No license server is set/)).toBeVisible();
    expect(screen.getByText('MAGNET_LICENSE_SERVER_URL')).toBeVisible();
    expect(
      screen.getByText(/license key and its instance ID.*IP address.*privacy notice first/),
    ).toBeVisible();
    expect(screen.queryByRole('link', { name: /Register/ })).toBeNull();
  });

  it('never links a license server address that is not http(s)', () => {
    show({ ...UNREGISTERED, licenseServerUrl: 'javascript:alert(1)' });
    expect(screen.queryByRole('link', { name: /Register/ })).toBeNull();
    expect(screen.getByText(/is not a web address/)).toBeVisible();
  });

  it('active: tier, account limit and lease expiry, with no key section to renew', () => {
    show(ACTIVE);
    expect(within(status()).getByText('Active')).toBeVisible();
    expect(status()).toHaveTextContent(/Tier team, up to 50 accounts\. .*Dec 3, 2026/);
    expect(screen.getByText('Up to 50')).toBeVisible();
    expect(screen.getByText('Lease expires')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Get or renew a key' })).toBeNull();
  });

  it('active: a limit of one is singular, and missing values are never printed', () => {
    const { container } = show({ state: 'active', maxAccounts: 1, expiresAt: 'not a date' });
    expect(status()).toHaveTextContent('up to 1 account.');
    expect(status()).toHaveTextContent('an unknown date');
    expect(container.textContent).not.toMatch(/null|undefined|NaN/);
  });

  it('expired: the lease date, the limit and how to renew', () => {
    show({ ...UNREGISTERED, state: 'expired', expiresAt: EXPIRES });
    expect(within(status()).getByText('Expired')).toBeVisible();
    expect(status()).toHaveTextContent(/lease expired on Dec 3, 2026/);
    expect(status()).toHaveTextContent('limited to 1 account');
    expect(screen.getByText('Expired on')).toBeVisible();
    expect(registerLink(/Renew license/)).toHaveAttribute('href', `${SERVER}/register`);
  });

  it('revoked: says to make a new key on the license server', () => {
    show({ ...UNREGISTERED, state: 'revoked' });
    expect(within(status()).getByText('Revoked')).toBeVisible();
    expect(status()).toHaveTextContent('Make a new key on the license server');
    expect(registerLink(/Make a new key/)).toHaveAttribute('href', `${SERVER}/register`);
  });

  it.each([
    ['malformed_key', /not a Magnet license key.*Copy the whole key/],
    ['unknown_key', /does not know this key.*make a new key/],
    ['bound_elsewhere', /already in use by another server.*Make a new key/],
    ['clock_rollback', /clock went back by more than 5 minutes.*Set the correct time/],
    [undefined, /could not be checked.*Make a new key/],
  ] as const)('invalid (%s): the reason and what to do', (reason, sentence) => {
    show({ ...UNREGISTERED, state: 'invalid', reason });
    expect(within(status()).getByText('Not valid')).toBeVisible();
    expect(status()).toHaveTextContent(sentence);
    expect(registerLink()).toBeVisible();
  });
});

describe('a key the lease was not issued for', () => {
  const CHANGED: License = { ...ACTIVE, keyId: 'new', leaseKeyId: 'old', lastRenewalOk: false };
  const reach = (): HTMLElement | null => screen.queryByText(/Can.t reach the license server/);

  it.each<[string, License, RegExp]>([
    [
      'unknown_key',
      { ...CHANGED, reason: 'unknown_key' },
      /new license key was rejected.*does not know this key/,
    ],
    [
      'bound_elsewhere',
      { ...CHANGED, reason: 'bound_elsewhere' },
      /new license key was rejected.*another server/,
    ],
    [
      'malformed_key',
      { ...CHANGED, keyId: undefined, lastRenewalOk: undefined, reason: 'malformed_key' },
      /not a Magnet license key/,
    ],
    [
      'a removed key',
      { ...CHANGED, keyId: undefined, lastRenewalOk: undefined, keySource: 'none' },
      /No license key is set/,
    ],
  ])(
    '%s: says so, that the previous lease counts only until its expiry, and offers a key',
    (_n, license, sentence) => {
      show(license);
      expect(status()).toHaveTextContent(sentence);
      expect(status()).toHaveTextContent(/previous lease counts only until Dec 3, 2026/);
      expect(status()).not.toHaveTextContent('renewed every 24 hours');
      expect(reach()).toBeNull();
      expect(screen.getByRole('heading', { name: 'Get or renew a key' })).toBeVisible();
    },
  );

  it('a new key whose request failed: not accepted yet, and the server was not reached', () => {
    show(CHANGED);
    expect(status()).toHaveTextContent(/has not accepted the new key yet.*counts only until Dec 3/);
    expect(reach()).toBeVisible();
  });
});

describe('the license server cannot be reached', () => {
  const warning = (): HTMLElement | null => screen.queryByText(/Can.t reach the license server/);

  it('warns with the expiry date while the lease is valid and the last renewal failed', () => {
    show({ ...ACTIVE, lastRenewalOk: false });
    expect(warning()?.closest('p')).toHaveTextContent(/Warning: .*still valid until Dec 3, 2026\./);
  });

  it.each<[string, License]>([
    ['the last renewal worked', ACTIVE],
    ['no attempt was made yet', { ...ACTIVE, lastRenewalOk: undefined }],
    ['the lease expired', { ...ACTIVE, state: 'expired', lastRenewalOk: false }],
    ['the key was revoked', { ...ACTIVE, state: 'revoked', lastRenewalOk: false }],
  ])('does not warn about a valid lease when %s', (_name, license) => {
    show(license);
    expect(warning()).toBeNull();
  });

  const NOT_YET = /last request to the license server failed/;

  it('unregistered with a key and a failed request: says the server was not reached', () => {
    show({ ...UNREGISTERED, keySource: 'settings', lastRenewalOk: false });
    expect(screen.getByText(NOT_YET)).toBeVisible();
    expect(screen.queryByText(/still valid until/)).toBeNull();
  });

  it.each<[string, Partial<License>]>([
    ['there is no key', { keySource: 'none' }],
    ['there is no license server', { keySource: 'settings', licenseServerUrl: undefined }],
  ])('unregistered says nothing of a failed request when %s', (_name, patch) => {
    show({ ...UNREGISTERED, lastRenewalOk: false, ...patch });
    expect(screen.queryByText(NOT_YET)).toBeNull();
  });
});

describe('the License page content', () => {
  it('has no email link, and the register link carries nothing but the address', () => {
    const { container } = show(UNREGISTERED);
    expect(container.querySelector('a[href^="mailto:"]')).toBeNull();
    expect(registerLink().getAttribute('href')).toBe(`${SERVER}/register`);
  });

  it('drops rows that have no value', () => {
    const { container } = show({ state: 'active', tier: 'team', expiresAt: EXPIRES });
    const labels = Array.from(container.querySelectorAll('dt')).map((dt) => dt.textContent);
    expect(labels).toEqual(['Tier', 'Lease expires']);
  });

  it('leaves out Details for a state-only license', () => {
    show({ state: 'unregistered' });
    expect(screen.queryByRole('heading', { name: 'Details' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Get or renew a key' })).toBeVisible();
  });

  it('shows the key ID and source as text, and a long tier', () => {
    const tier = 'A'.repeat(300);
    show({ ...ACTIVE, tier, keyId: 'key-2026-1', keySource: 'environment', instanceId: INSTANCE });
    expect(screen.getByText('key-2026-1')).toBeVisible();
    expect(screen.getByText('Server environment')).toBeVisible();
    expect(screen.getByText(INSTANCE)).toBeVisible();
    expect(screen.getAllByText(tier).length).toBeGreaterThan(0);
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
    show(UNREGISTERED);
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
    show(UNREGISTERED);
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
