import { fireEvent, render, screen } from '@testing-library/react';
import type { License } from '../apiTypes';
import { LICENSE_NOTICE_DISMISSED_KEY, LicenseNotice } from './LicenseNotice';
import { licenseNoticeFor } from './licenseNotice';

const NOW = Date.UTC(2026, 10, 27, 12);
const DAY = 86400000;
const iso = (offsetDays: number): string => new Date(NOW + offsetDays * DAY).toISOString();

function show(license: License | null, isAdmin: boolean, onLicensePage = false) {
  return render(
    <LicenseNotice license={license} isAdmin={isAdmin} onLicensePage={onLicensePage} now={NOW} />,
  );
}

afterEach(() => {
  window.sessionStorage.clear();
  window.history.pushState({}, '', '/');
});

describe('who sees what', () => {
  const cases: Array<[string, License, boolean, string | null]> = [
    ['trial, admin', { state: 'trial' }, true, "This Magnet server isn't registered yet."],
    ['trial, member', { state: 'trial' }, false, null],
    [
      'unregistered, admin',
      { state: 'unregistered' },
      true,
      "This Magnet server isn't registered. Everything still works.",
    ],
    [
      'unregistered, member',
      { state: 'unregistered' },
      false,
      "This Magnet server isn't registered. An administrator can register it in Settings.",
    ],
    ['valid free, admin', { state: 'valid', tier: 'free' }, true, null],
    ['valid paid, member', { state: 'valid', tier: 'paid' }, false, null],
    ['valid evaluation, member', { state: 'valid', tier: 'evaluation' }, false, null],
    [
      'valid evaluation, admin',
      { state: 'valid', tier: 'evaluation', expiresAt: iso(12) },
      true,
      'Evaluation license: 12 days left.',
    ],
    [
      'grace, admin',
      { state: 'grace', expiresAt: '2026-11-03T00:00:00Z', graceEndsAt: '2026-12-03T00:00:00Z' },
      true,
      'Your Magnet license expired on Nov 3, 2026. Everything still works. Renew it by Dec 3, 2026.',
    ],
    ['grace, member', { state: 'grace' }, false, null],
    [
      'expired, admin',
      { state: 'expired', expiresAt: '2026-12-03T00:00:00Z' },
      true,
      'Your Magnet license expired on Dec 3, 2026. Everything still works.',
    ],
    [
      'expired, member',
      { state: 'expired' },
      false,
      "This Magnet server's license has expired. An administrator can renew it in Settings.",
    ],
    [
      'invalid, admin',
      { state: 'invalid' },
      true,
      "This Magnet server's license key isn't valid. Everything still works.",
    ],
    [
      'invalid, member',
      { state: 'invalid' },
      false,
      "This Magnet server's license key isn't valid. An administrator can fix it in Settings.",
    ],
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
    expect(licenseNoticeFor(null, false, NOW)).toBeNull();
  });
});

describe('evaluation day count', () => {
  const evaluation = (offsetDays: number): License => ({
    state: 'valid',
    tier: 'evaluation',
    expiresAt: iso(offsetDays),
  });

  it('says 1 day left, ends today, and does not go negative', () => {
    expect(licenseNoticeFor(evaluation(1), true, NOW)?.text).toBe(
      'Evaluation license: 1 day left.',
    );
    expect(licenseNoticeFor(evaluation(0), true, NOW)?.text).toBe(
      'Evaluation license: ends today.',
    );
    expect(licenseNoticeFor(evaluation(-2), true, NOW)?.text).toBe(
      'Evaluation license: ends today.',
    );
  });

  it('drops the days when the date is missing or invalid', () => {
    const none: License = { state: 'valid', tier: 'evaluation' };
    expect(licenseNoticeFor(none, true, NOW)?.text).toBe('Evaluation license.');
    expect(licenseNoticeFor({ ...none, expiresAt: 'nope' }, true, NOW)?.text).toBe(
      'Evaluation license.',
    );
  });

  it('leaves the date out of the grace and expired text when it is unknown', () => {
    expect(licenseNoticeFor({ state: 'grace' }, true, NOW)?.text).toBe(
      'Your Magnet license has expired. Everything still works.',
    );
    expect(licenseNoticeFor({ state: 'expired' }, true, NOW)?.text).toBe(
      'Your Magnet license has expired. Everything still works.',
    );
  });
});

describe('the link', () => {
  it.each([
    ['trial', 'Register'],
    ['unregistered', 'Register'],
    ['grace', 'Renew'],
    ['expired', 'Renew'],
    ['invalid', 'Check license'],
  ] as const)('%s offers a real link to the License page: %s', (state, label) => {
    show({ state }, true);
    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', '/settings/license');
  });

  it('offers License for an evaluation key', () => {
    show({ state: 'valid', tier: 'evaluation', expiresAt: iso(5) }, true);
    expect(screen.getByRole('link', { name: 'License' })).toHaveAttribute(
      'href',
      '/settings/license',
    );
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

describe('dismissal', () => {
  it.each(['trial', 'grace'] as const)('%s can be dismissed for the browser session', (state) => {
    const { unmount } = show({ state }, true);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(window.sessionStorage.getItem(LICENSE_NOTICE_DISMISSED_KEY)).toBe(state);
    unmount();
    expect(show({ state }, true).container).toBeEmptyDOMElement();
  });

  it('can be dismissed for an evaluation key', () => {
    show({ state: 'valid', tier: 'evaluation', expiresAt: iso(3) }, true);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it.each(['unregistered', 'expired', 'invalid'] as const)(
    '%s cannot be dismissed, for admins or members',
    (state) => {
      const admin = show({ state }, true);
      expect(screen.queryByRole('button')).toBeNull();
      admin.unmount();
      show({ state }, false);
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.getByRole('status')).toBeVisible();
    },
  );

  it('does not hide a different state after a dismissal', () => {
    window.sessionStorage.setItem(LICENSE_NOTICE_DISMISSED_KEY, 'grace');
    show({ state: 'trial' }, true);
    expect(screen.getByRole('status')).toBeVisible();
  });

  it('ignores a stored dismissal for a notice that cannot be dismissed', () => {
    window.sessionStorage.setItem(LICENSE_NOTICE_DISMISSED_KEY, 'expired');
    show({ state: 'expired' }, true);
    expect(screen.getByRole('status')).toBeVisible();
  });

  it('keeps working when storage throws', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    show({ state: 'trial' }, true);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
    jest.restoreAllMocks();
  });
});

describe('nothing is blocked', () => {
  it('is a status line with text and at most a link and a dismiss button, never a dialog', () => {
    show({ state: 'expired' }, true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toBeVisible();
  });
});
