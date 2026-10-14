import { UserManager, type User } from 'oidc-client-ts';

/** Path the identity provider redirects back to. */
export const CALLBACK_PATH = '/callback';
const SCOPE = 'openid profile';

/** Settings for the OIDC client. */
export interface AuthConfig {
  issuer: string;
  clientId: string;
  origin: string;
}

/** Authentication surface used by the app. */
export interface AuthClient {
  /** Restores a stored session; resolves the access token or null. */
  load(): Promise<string | null>;
  /** Current access token, null when signed out. */
  getToken(): string | null;
  signIn(): Promise<void>;
  signOut(): Promise<void>;
  /** Completes the authorization-code redirect on /callback. */
  completeSignIn(): Promise<void>;
  /** Subscribes to token changes; returns an unsubscribe function. */
  onChange(cb: (token: string | null) => void): () => void;
}

function tokenOf(user: User | null): string | null {
  return user && !user.expired ? user.access_token : null;
}

function subscribe(
  manager: UserManager,
  update: (user: User | null) => string | null,
  cb: (token: string | null) => void,
): () => void {
  const loaded = (user: User): void => cb(update(user));
  const unloaded = (): void => cb(update(null));
  manager.events.addUserLoaded(loaded);
  manager.events.addUserUnloaded(unloaded);
  return () => {
    manager.events.removeUserLoaded(loaded);
    manager.events.removeUserUnloaded(unloaded);
  };
}

/**
 * Creates the OIDC client (authorization code + PKCE, silent renew).
 * @param config - issuer, client id and app origin.
 * @returns the auth client.
 */
export function createAuth(config: AuthConfig): AuthClient {
  const manager = new UserManager({
    authority: config.issuer,
    client_id: config.clientId,
    redirect_uri: `${config.origin}${CALLBACK_PATH}`,
    post_logout_redirect_uri: config.origin,
    response_type: 'code',
    scope: SCOPE,
    automaticSilentRenew: true,
  });
  let token: string | null = null;
  const update = (user: User | null): string | null => (token = tokenOf(user));
  return {
    load: async () => update(await manager.getUser()),
    getToken: () => token,
    signIn: () => manager.signinRedirect(),
    signOut: () => manager.signoutRedirect(),
    completeSignIn: async () => {
      update(await manager.signinRedirectCallback());
    },
    onChange: (cb) => subscribe(manager, update, cb),
  };
}
