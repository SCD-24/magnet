import { fireEvent, render, screen } from '@testing-library/react';
import type { License } from '../apiTypes';
import { LicenseNotice } from './LicenseNotice';
import { licenseNoticeFor } from './licenseNotice';

function show(license: License | null, isAdmin: boolean, onLicensePage = false) {
  return render(
    <LicenseNotice license={license} isAdmin={isAdmin} onLicensePage={onLicensePage} />,
  );
}

afterEach(() => {
  window.history.pushState({}, '', '/');
});

const KEY_CHANGED: License = {
  state: 'active',
  keyId: 'new',
  leaseKeyId: 'old',
  keySource: 'settings',
  expiresAt: '2026-12-03T00:00:00Z',
};

describe('who sees what', () => {
  const ONE = 'It is limited to 1 account.';
  const LIMITED = 'This server is limited to 1 account.';
  const FIX = 'An administrator can fix it in Settings.';
  const cases: Array<[string, License, boolean, string | null]> = [
    ['unregistered, admin', { state: 'unregistered' }, true, `isn't registered. ${ONE}`],
    [
      'unregistered, member',
      { state: 'unregistered' },
      false,
      "This Magnet server isn't registered. An administrator can register it in Settings.",
    ],
    ['active, admin', { state: 'active', tier: 'team' }, true, null],
    ['active, member', { state: 'active' }, false, null],
    [
      'active with a rejected new key, admin',
      { ...KEY_CHANGED, reason: 'unknown_key' },
      true,
      "new license key isn't known to the license server. The previous lease counts only until Dec 3, 2026.",
    ],
    [
      'active with a removed key, admin',
      { ...KEY_CHANGED, keyId: undefined, keySource: 'none' },
      true,
      'has no license key. The previous lease counts only until Dec 3, 2026.',
    ],
    [
      'active with a rejected new key, member',
      { ...KEY_CHANGED, reason: 'unknown_key' },
      false,
      null,
    ],
    [
      'expired, admin',
      { state: 'expired', expiresAt: '2026-12-03T00:00:00Z' },
      true,
      `Your Magnet license expired on Dec 3, 2026. This server is limited to 1 account.`,
    ],
    [
      'expired without a date, admin',
      { state: 'expired' },
      true,
      'Your Magnet license has expired.',
    ],
    [
      'expired, member',
      { state: 'expired' },
      false,
      "This Magnet server's license has expired. An administrator can renew it in Settings.",
    ],
    ['revoked, admin', { state: 'revoked' }, true, `license key was revoked. ${LIMITED}`],
    ['revoked, member', { state: 'revoked' }, false, `license key was revoked. ${FIX}`],
    ['invalid, admin', { state: 'invalid' }, true, `license key isn't valid. ${LIMITED}`],
    ['invalid, member', { state: 'invalid' }, false, `license key isn't valid. ${FIX}`],
  ];

  it.each(cases)('%s', (_name, license, isAdmin, text) => {
    const { container } = show(license, isAdmin);
    if (text === null) {
      expect(container).toBeEmptyDOMElement();
      return;
    }
    expect(screen.getByRole('status')).toHaveTextContent(text);
  });

  it('shows nothing when the server does not report a license', () => {
    expect(show(null, true).container).toBeEmptyDOMElement();
    expect(licenseNoticeFor(null, false)).toBeNull();
  });
});

describe('the link', () => {
  it.each([
    ['unregistered', 'Register'],
    ['expired', 'Renew'],
    ['revoked', 'Check license'],
    ['invalid', 'Check license'],
  ] as const)('%s offers a real link to the License page: %s', (state, label) => {
    show({ state }, true);
    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', '/settings/license');
  });

  it('is not offered to members', () => {
    show({ state: 'expired' }, false);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('opens the License page in place on a plain click', () => {
    show({ state: 'unregistered' }, true);
    fireEvent.click(screen.getByRole('link', { name: 'Register' }));
    expect(window.location.pathname).toBe('/settings/license');
  });

  it('leaves ctrl-click to the browser', () => {
    show({ state: 'unregistered' }, true);
    fireEvent.click(screen.getByRole('link', { name: 'Register' }), { ctrlKey: true });
    expect(window.location.pathname).toBe('/');
  });

  it('is left out on the License page itself, where the text stays', () => {
    show({ state: 'unregistered' }, true, true);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent("This Magnet server isn't registered.");
  });
});

describe('nothing is blocked', () => {
  it('is a status line with text and a link, with no dismiss button and never a dialog', () => {
    show({ state: 'expired' }, true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('status')).toBeVisible();
  });
});
