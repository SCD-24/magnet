import { createAuth } from './auth';

const settingsSeen: unknown[] = [];
const signinRedirect = jest.fn();
const getUser = jest.fn();
const loadedHandlers: Array<(user: unknown) => void> = [];

jest.mock('oidc-client-ts', () => ({
  UserManager: class {
    events = {
      addUserLoaded: jest.fn((cb: (user: unknown) => void) => loadedHandlers.push(cb)),
      addUserUnloaded: jest.fn(),
      removeUserLoaded: jest.fn(),
      removeUserUnloaded: jest.fn(),
    };
    signinRedirect = signinRedirect;
    getUser = getUser;
    constructor(settings: unknown) {
      settingsSeen.push(settings);
    }
  },
}));

describe('createAuth', () => {
  it('configures code flow with silent renew and the /callback redirect', async () => {
    const auth = createAuth({ issuer: 'http://iss', clientId: 'magnet-web', origin: 'http://app' });
    expect(settingsSeen[0]).toMatchObject({
      authority: 'http://iss',
      client_id: 'magnet-web',
      redirect_uri: 'http://app/callback',
      response_type: 'code',
      automaticSilentRenew: true,
    });
    await auth.signIn();
    expect(signinRedirect).toHaveBeenCalled();
  });

  it('exposes the access token of a non-expired user only', async () => {
    const auth = createAuth({ issuer: 'i', clientId: 'c', origin: 'o' });
    getUser.mockResolvedValueOnce({ access_token: 'abc', expired: false });
    await expect(auth.load()).resolves.toBe('abc');
    expect(auth.getToken()).toBe('abc');
    getUser.mockResolvedValueOnce({ access_token: 'old', expired: true });
    await expect(auth.load()).resolves.toBeNull();
  });

  it('publishes the renewed token to onChange subscribers', () => {
    const auth = createAuth({ issuer: 'i', clientId: 'c', origin: 'o' });
    const seen = jest.fn();
    auth.onChange(seen);
    loadedHandlers[loadedHandlers.length - 1]({ access_token: 'fresh', expired: false });
    expect(seen).toHaveBeenCalledWith('fresh');
    expect(auth.getToken()).toBe('fresh');
  });
});
