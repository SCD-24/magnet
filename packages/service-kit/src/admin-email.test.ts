import { describe, expect, it } from 'vitest';
import { isAdminEmail, parseAdminEmails } from './admin-email.js';

describe('isAdminEmail', () => {
  it('matches a verified email case-insensitively and never an unverified one', () => {
    expect(isAdminEmail('Boss@X.io', true, ' boss@x.IO , a@b.c')).toBe(true);
    expect(isAdminEmail('boss@x.io', false, 'boss@x.io')).toBe(false);
    expect(isAdminEmail(undefined, true, 'boss@x.io')).toBe(false);
  });

  it('reads the env on every call and fails closed when unset or empty', () => {
    const original = process.env.MAGNET_ADMIN_EMAILS;
    try {
      process.env.MAGNET_ADMIN_EMAILS = 'boss@x.io';
      expect(isAdminEmail('boss@x.io', true)).toBe(true);
      process.env.MAGNET_ADMIN_EMAILS = 'other@x.io';
      expect(isAdminEmail('boss@x.io', true)).toBe(false);
      delete process.env.MAGNET_ADMIN_EMAILS;
      expect(isAdminEmail('boss@x.io', true)).toBe(false);
      expect(parseAdminEmails('').size).toBe(0);
    } finally {
      if (original === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
      else process.env.MAGNET_ADMIN_EMAILS = original;
    }
  });
});
