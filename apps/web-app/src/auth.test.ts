import { createAuth, STEP_UP_ACR } from './auth';

const settingsSeen: unknown[] = [];
const signinRedirect = jest.fn();
const getUser = jest.fn();
const signinRedirectCallback = jest.fn();
const loadedHandlers: Array<(user: unknown) => void> = [];

jest.mock('oidc-client-ts', () => ({
  WebStorageStateStore: class {
    constructor(public settings: unknown) {}
  },
  UserManager: class {
    events = {
      addUserLoaded: jest.fn((cb: (user: unknown) => void) => loadedHandlers.push(cb)),
      addUserUnloaded: jest.fn(),
      removeUserLoaded: jest.fn(),
      removeUserUnloaded: jest.fn(),
    };
    signinRedirect = signinRedirect;
    getUser = getUser;
    signinRedirectCallback = signinRedirectCallback;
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

  it('keeps return state in sessionStorage, never localStorage', () => {
    createAuth({ issuer: 'i', clientId: 'c', origin: 'o' });
    const seen = settingsSeen[settingsSeen.length - 1] as { stateStore: { settings: unknown } };
    expect(seen.stateStore.settings).toEqual({ store: window.sessionStorage });
  });

  it('steps up with acr_values, max_age 0 and the return state', async () => {
    const auth = createAuth({ issuer: 'i', clientId: 'c', origin: 'o' });
    const state = { approvalId: 'AP1', threadId: 'T1' };
    await auth.stepUp(state);
    expect(signinRedirect).toHaveBeenLastCalledWith({ acr_values: STEP_UP_ACR, max_age: 0, state });
    expect(STEP_UP_ACR).toBe('stepup');
  });

  it('returns the carried state from completeSignIn', async () => {
    const auth = createAuth({ issuer: 'i', clientId: 'c', origin: 'o' });
    const state = { approvalId: 'AP1', threadId: 'T1' };
    signinRedirectCallback.mockResolvedValueOnce({ access_token: 't', expired: false, state });
    await expect(auth.completeSignIn()).resolves.toEqual(state);
    expect(auth.getToken()).toBe('t');
    signinRedirectCallback.mockResolvedValueOnce({ access_token: 'u', expired: false });
    await expect(auth.completeSignIn()).resolves.toBeUndefined();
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
