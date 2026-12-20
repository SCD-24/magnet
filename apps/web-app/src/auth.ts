import { ErrorResponse, UserManager, WebStorageStateStore, type User } from 'oidc-client-ts';

export const CALLBACK_PATH = '/callback';
const SCOPE = 'openid profile';

const REFRESH_REJECTED_ERROR = 'invalid_grant';

export const STEP_UP_ACR = 'stepup';
const MAX_AGE_FRESH = 0;

export interface StepUpState {
  approvalId: string;
  threadId?: string;
  agentId?: string;
  returnTo?: 'settings';
  linkCode?: string;
  skipAll?: boolean;
  skipAllAgentId?: string;
  overrideAgentId?: string;
  allowHost?: string;
  bundleId?: string;
  rootAgentId?: string;
  cancelErasure?: boolean;
}

export interface AuthConfig {
  issuer: string;
  clientId: string;
  origin: string;
}

export interface AuthClient {
  load(): Promise<string | null>;
  getToken(): string | null;
  signIn(): Promise<void>;
  signOut(): Promise<void>;
  stepUp(returnState: StepUpState): Promise<void>;
  completeSignIn(): Promise<StepUpState | undefined>;
  onChange(cb: (token: string | null) => void): () => void;
}

export type RenewResult = 'renewed' | 'rejected' | 'unavailable';

export type RenewableAuth = AuthClient & {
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
