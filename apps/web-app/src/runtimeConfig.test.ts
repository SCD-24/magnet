import { runtimeConfig } from './runtimeConfig';

describe('runtimeConfig', () => {
  it('returns the non-empty string values of window.__MAGNET_CONFIG__', () => {
    const source = {
      __MAGNET_CONFIG__: {
        VITE_PLATFORM_API_URL: 'https://api.example.com',
        VITE_OIDC_CLIENT_ID: 'magnet-web',
      },
    };
    expect(runtimeConfig(source)).toEqual({
      VITE_PLATFORM_API_URL: 'https://api.example.com',
      VITE_OIDC_CLIENT_ID: 'magnet-web',
    });
  });

  it('ignores empty strings so a blank value never hides the build-time one', () => {
    expect(runtimeConfig({ __MAGNET_CONFIG__: { VITE_PLATFORM_API_URL: '', A: 'x' } })).toEqual({
      A: 'x',
    });
  });

  it('ignores values that are not strings', () => {
    const source = { __MAGNET_CONFIG__: { VITE_PLATFORM_API_URL: 7, B: null, C: {}, D: 'ok' } };
    expect(runtimeConfig(source)).toEqual({ D: 'ok' });
  });

  it.each([undefined, null, 'text', 5, true])('gives nothing for a config of %p', (value) => {
    expect(runtimeConfig({ __MAGNET_CONFIG__: value })).toEqual({});
  });

  it('gives nothing when there is no config at all (local development, a build from source)', () => {
    expect(runtimeConfig({})).toEqual({});
    expect(runtimeConfig()).toEqual({});
  });
});
