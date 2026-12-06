import { ErrorResponse, UserManager, WebStorageStateStore, type User } from 'oidc-client-ts';

/** Path the identity provider redirects back to. */
export const CALLBACK_PATH = '/callback';
const SCOPE = 'openid profile';

/** OAuth error meaning the refresh token is expired or revoked; other token errors may be transient. */
const REFRESH_REJECTED_ERROR = 'invalid_grant';

/** Authentication context class reference Keycloak uses for step-up. */
export const STEP_UP_ACR = 'stepup';
const MAX_AGE_FRESH = 0;

/** State carried through a step-up redirect so the UI can resume the approval. */
export interface StepUpState {
  approvalId: string;
  /** Absent when the redirect started outside a thread; the chat opens the agent's latest one. */
  threadId?: string;
  /** Agent the approval belongs to; absent in state saved by older versions. */
  agentId?: string;
  /** Set when the redirect started in settings; the app reopens settings on return. */
  returnTo?: 'settings';
  /** Link code being confirmed when the redirect started, so it can be re-entered. */
  linkCode?: string;
  /** Set when the redirect started at the skip-all switch, so its question opens again. */
  skipAll?: boolean;
  /** Agent whose skip-all switch started the redirect; its chat opens, and its question again. */
  skipAllAgentId?: string;
  /** Agent whose "act on web content" override started the redirect; its note says verified. */
  overrideAgentId?: string;
  /** Site an all-agent allowlist add was for; the add form is filled with it again. */
  allowHost?: string;
  /** Bundle whose allow (or edit) started the redirect; the bundles section says verified. */
  bundleId?: string;
  /** Agent whose Allow root save started the redirect; its root switch says verified. */
  rootAgentId?: string;
  /** Set when the redirect started at "Cancel deletion", so the screen says it is verified on return (the user clicks again). */
  cancelErasure?: boolean;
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

/** Outcome of a silent renewal: new token, IdP refusal, or transient failure. */
export type RenewResult = 'renewed' | 'rejected' | 'unavailable';

/** Auth client that can renew its access token without a redirect. */
export type RenewableAuth = AuthClient & {
  /** Silently renews the token; concurrent callers share one attempt. */
  renew(): Promise<RenewResult>;
};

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

async function renewOnce(
  manager: UserManager,
  update: (user: User | null) => string | null,
): Promise<RenewResult> {
  const current = await manager.getUser();
  if (!current?.refresh_token) return 'rejected';
  try {
    update(await manager.signinSilent());
    return 'renewed';
  } catch (err) {
    const rejected = err instanceof ErrorResponse && err.error === REFRESH_REJECTED_ERROR;
    return rejected ? 'rejected' : 'unavailable';
  }
}

function shareInflight<T>(run: () => Promise<T>): () => Promise<T> {
  let inflight: Promise<T> | null = null;
  return () => (inflight ??= run().finally(() => (inflight = null)));
}

/**
 * Creates the OIDC client (authorization code + PKCE, silent renew).
 * @param config - issuer, client id and app origin.
 * @returns the auth client.
 */
export function createAuth(config: AuthConfig): RenewableAuth {
  const manager = createManager(config);
  let token: string | null = null;
  const update = (user: User | null): string | null => (token = tokenOf(user));
  return {
    renew: shareInflight(() => renewOnce(manager, update)),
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
