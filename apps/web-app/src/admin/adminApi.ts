import { send, type ApiConfig } from '../api';
import { feedbackApi, type AdminFeedbackPage } from '../feedbackApi';
import { licenseApi, type LicenseApi } from '../license/licenseApi';

const FEEDBACK_PAGE_SIZE = 20;

export type SignupStatus = 'pending' | 'approved' | 'rejected';

export type ListStatus = 'pending' | 'rejected';

export interface PendingUser {
  id: string;
  username: string;
  email: string;
  emailVerified: boolean;
  signedUpAt: string;
  status: SignupStatus;
}

export interface DecisionParty {
  username: string;
  deleted: boolean;
}

export interface AccountDecision {
  id: string;
  decidedAt: string;
  decision: 'approved' | 'rejected';
  admin: DecisionParty;
  person: DecisionParty;
}

export interface DecisionsPage {
  decisions: AccountDecision[];
  nextCursor: string | null;
}

export interface AdminApi {
  license: LicenseApi;
  listUsers(status: ListStatus): Promise<PendingUser[]>;
  fetchDecisions(cursor?: string): Promise<DecisionsPage>;
  approveUser(id: string): Promise<{ id: string; status: SignupStatus }>;
  rejectUser(id: string): Promise<{ id: string; status: SignupStatus }>;
  listFeedback(before?: string): Promise<AdminFeedbackPage>;
}

function decisionsUrl(apiUrl: string, cursor: string | undefined): string {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  return `${apiUrl}/v1/admin/decisions${query}`;
}

export function adminApi(config: ApiConfig): AdminApi {
  const base = `${config.apiUrl}/v1/admin/users`;
  const act = (id: string, verb: 'approve' | 'reject') =>
    send<{ id: string; status: SignupStatus }>(
      config,
      `${base}/${encodeURIComponent(id)}/${verb}`,
      {},
      'POST',
    );
  const feedback = feedbackApi(config);
  return {
    license: licenseApi(config),
    listFeedback: (before) => feedback.listAdminFeedback({ limit: FEEDBACK_PAGE_SIZE, before }),
    listUsers: async (status) =>
      (await send<{ users: PendingUser[] }>(config, `${base}?status=${status}`)).users,
    fetchDecisions: (cursor) => send<DecisionsPage>(config, decisionsUrl(config.apiUrl, cursor)),
    approveUser: (id) => act(id, 'approve'),
    rejectUser: (id) => act(id, 'reject'),
  };
}
