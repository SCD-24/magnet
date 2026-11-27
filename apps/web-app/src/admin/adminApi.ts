import { send, type ApiConfig } from '../api';
import { licenseApi, type LicenseApi } from '../license/licenseApi';

/** Approval state of an account. */
export type SignupStatus = 'pending' | 'approved' | 'rejected';

/** Which accounts the admin list returns. */
export type ListStatus = 'pending' | 'rejected';

/** A sign-up as the admin API lists it. */
export interface PendingUser {
  id: string;
  username: string;
  email: string;
  emailVerified: boolean;
  signedUpAt: string;
  status: SignupStatus;
}

/** A person named in a decision row; `deleted` when the account is gone. */
export interface DecisionParty {
  username: string;
  deleted: boolean;
}

/** One approve/reject decision of the activity log. */
export interface AccountDecision {
  id: string;
  decidedAt: string;
  decision: 'approved' | 'rejected';
  admin: DecisionParty;
  person: DecisionParty;
}

/** One page of decisions, newest first; `nextCursor` is null on the last page. */
export interface DecisionsPage {
  decisions: AccountDecision[];
  nextCursor: string | null;
}

/** Calls of the admin API (`/v1/admin/users`). Failures reject with an ApiError (403 for non-admins). */
export interface AdminApi {
  /** Saves the license key (`PUT /v1/admin/license`); the License page uses it. */
  license: LicenseApi;
  listUsers(status: ListStatus): Promise<PendingUser[]>;
  fetchDecisions(cursor?: string): Promise<DecisionsPage>;
  approveUser(id: string): Promise<{ id: string; status: SignupStatus }>;
  rejectUser(id: string): Promise<{ id: string; status: SignupStatus }>;
}

function decisionsUrl(apiUrl: string, cursor: string | undefined): string {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  return `${apiUrl}/v1/admin/decisions${query}`;
}

/**
 * Builds the admin client.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function adminApi(config: ApiConfig): AdminApi {
  const base = `${config.apiUrl}/v1/admin/users`;
  const act = (id: string, verb: 'approve' | 'reject') =>
    send<{ id: string; status: SignupStatus }>(
      config,
      `${base}/${encodeURIComponent(id)}/${verb}`,
      {},
      'POST',
    );
  return {
    license: licenseApi(config),
    listUsers: async (status) =>
      (await send<{ users: PendingUser[] }>(config, `${base}?status=${status}`)).users,
    fetchDecisions: (cursor) => send<DecisionsPage>(config, decisionsUrl(config.apiUrl, cursor)),
    approveUser: (id) => act(id, 'approve'),
    rejectUser: (id) => act(id, 'reject'),
  };
}
