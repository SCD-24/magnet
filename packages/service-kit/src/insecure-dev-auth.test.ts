import { afterEach, describe, expect, it, vi } from 'vitest';
import { insecureDevAuthEnabled } from './insecure-dev-auth.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('insecureDevAuthEnabled', () => {
  it.each([undefined, '', '0', 'true', 'TRUE', 'yes', ' 1', '1 ', '01'])(
    'is false for MAGNET_INSECURE_DEV_AUTH=%j',
    (value) => {
      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', value);
      expect(insecureDevAuthEnabled()).toBe(false);
    },
  );

  it('is true only for exactly "1"', () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    expect(insecureDevAuthEnabled()).toBe(true);
  });

  it('is false for "1" when NODE_ENV is production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    expect(insecureDevAuthEnabled()).toBe(false);
  });
});
