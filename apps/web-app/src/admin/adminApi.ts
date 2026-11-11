import { send, type ApiConfig } from '../api';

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

/** Calls of the admin API (`/v1/admin/users`). Failures reject with an ApiError (403 for non-admins). */
export interface AdminApi {
  listUsers(status: ListStatus): Promise<PendingUser[]>;
  approveUser(id: string): Promise<{ id: string; status: SignupStatus }>;
  rejectUser(id: string): Promise<{ id: string; status: SignupStatus }>;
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
    listUsers: async (status) =>
      (await send<{ users: PendingUser[] }>(config, `${base}?status=${status}`)).users,
    approveUser: (id) => act(id, 'approve'),
    rejectUser: (id) => act(id, 'reject'),
  };
}
