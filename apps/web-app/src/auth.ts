import { UserManager, WebStorageStateStore, type User } from 'oidc-client-ts';

/** Path the identity provider redirects back to. */
export const CALLBACK_PATH = '/callback';
const SCOPE = 'openid profile';

/** Authentication context class reference Keycloak uses for step-up. */
export const STEP_UP_ACR = 'stepup';
const MAX_AGE_FRESH = 0;

/** State carried through a step-up redirect so the UI can resume the approval. */
export interface StepUpState {
  approvalId: string;
  threadId: string;
  /** Agent the approval belongs to; absent in state saved by older versions. */
  agentId?: string;
  /** Set when the redirect started in settings; the app reopens settings on return. */
  returnTo?: 'settings';
  /** Link code being confirmed when the redirect started, so it can be re-entered. */
  linkCode?: string;
}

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
  /** Re-authenticates with the step-up level, carrying returnState through the redirect. */
  stepUp(returnState: StepUpState): Promise<void>;
  /** Completes the authorization-code redirect on /callback; resolves the carried state. */
  completeSignIn(): Promise<StepUpState | undefined>;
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

function createManager(config: AuthConfig): UserManager {
  return new UserManager({
    authority: config.issuer,
    client_id: config.clientId,
    redirect_uri: `${config.origin}${CALLBACK_PATH}`,
    post_logout_redirect_uri: config.origin,
    response_type: 'code',
    scope: SCOPE,
    automaticSilentRenew: true,
    // Return state (may carry a link code) lives in sessionStorage only; oidc removes it after use.
    stateStore: new WebStorageStateStore({ store: window.sessionStorage }),
  });
}

/**
 * Creates the OIDC client (authorization code + PKCE, silent renew).
 * @param config - issuer, client id and app origin.
 * @returns the auth client.
 */
export function createAuth(config: AuthConfig): AuthClient {
  const manager = createManager(config);
  let token: string | null = null;
  const update = (user: User | null): string | null => (token = tokenOf(user));
  return {
    load: async () => update(await manager.getUser()),
    getToken: () => token,
    signIn: () => manager.signinRedirect(),
    signOut: () => manager.signoutRedirect(),
    stepUp: (returnState) =>
      manager.signinRedirect({
        acr_values: STEP_UP_ACR,
        max_age: MAX_AGE_FRESH,
        state: returnState,
      }),
    completeSignIn: async () => {
      const user = await manager.signinRedirectCallback();
      update(user);
      return user.state as StepUpState | undefined;
    },
    onChange: (cb) => subscribe(manager, update, cb),
  };
}
