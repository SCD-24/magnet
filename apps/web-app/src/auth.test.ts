import { ErrorResponse, ErrorTimeout } from 'oidc-client-ts';
import { createAuth, STEP_UP_ACR } from './auth';

const settingsSeen: unknown[] = [];
const signinRedirect = jest.fn();
const getUser = jest.fn();
const signinRedirectCallback = jest.fn();
const signinSilent = jest.fn();
const loadedHandlers: Array<(user: unknown) => void> = [];

jest.mock('oidc-client-ts', () => ({
  ErrorResponse: class ErrorResponse extends Error {
    readonly error: string | null;
    constructor(args: { error?: string | null }) {
      super(args.error ?? 'error');
      this.error = args.error ?? null;
    }
  },
  ErrorTimeout: class ErrorTimeout extends Error {},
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
    signinSilent = signinSilent;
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

  describe('renew', () => {
    const make = async (
      user: unknown = { access_token: 'old', refresh_token: 'r', expired: false },
    ) => {
      const auth = createAuth({ issuer: 'i', clientId: 'c', origin: 'o' });
      getUser.mockResolvedValue(user);
      return auth;
    };

    afterEach(() => {
      getUser.mockReset();
      signinSilent.mockReset();
    });

    it('shares one silent renewal between concurrent callers and publishes the token', async () => {
      const auth = await make();
      const seen = jest.fn();
      auth.onChange(seen);
      const fresh = { access_token: 'new', refresh_token: 'r', expired: false };
      signinSilent.mockImplementationOnce(async () => {
        loadedHandlers[loadedHandlers.length - 1](fresh);
        return fresh;
      });
      const results = await Promise.all([auth.renew(), auth.renew()]);
      expect(results).toEqual(['renewed', 'renewed']);
      expect(signinSilent).toHaveBeenCalledTimes(1);
      expect(auth.getToken()).toBe('new');
      expect(seen).toHaveBeenCalledWith('new');
    });

    it('starts a new renewal once the previous one settled', async () => {
      const auth = await make();
      signinSilent.mockResolvedValue({ access_token: 'n', expired: false });
      await auth.renew();
      await auth.renew();
      expect(signinSilent).toHaveBeenCalledTimes(2);
    });

    it('rejects without a user or refresh token, without calling the IdP', async () => {
      await expect((await make(null)).renew()).resolves.toBe('rejected');
      await expect((await make({ access_token: 'a', expired: false })).renew()).resolves.toBe(
        'rejected',
      );
      expect(signinSilent).not.toHaveBeenCalled();
    });

    it('maps IdP rejection to rejected, timeout and other errors to unavailable', async () => {
      const auth = await make();
      signinSilent.mockRejectedValueOnce(new ErrorResponse({ error: 'invalid_grant' } as never));
      await expect(auth.renew()).resolves.toBe('rejected');
      signinSilent.mockRejectedValueOnce(
        new ErrorResponse({ error: 'temporarily_unavailable' } as never),
      );
      await expect(auth.renew()).resolves.toBe('unavailable');
      signinSilent.mockRejectedValueOnce(new ErrorResponse({ error: 'server_error' } as never));
      await expect(auth.renew()).resolves.toBe('unavailable');
      signinSilent.mockRejectedValueOnce(new ErrorTimeout('slow'));
      await expect(auth.renew()).resolves.toBe('unavailable');
      signinSilent.mockRejectedValueOnce(new Error('network'));
      await expect(auth.renew()).resolves.toBe('unavailable');
    });
  });
});
