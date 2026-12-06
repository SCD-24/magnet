import { z } from 'zod';
import { send, type ApiConfig } from './api';

/** The account erasure request as GET /v1/account/erasure answers it. */
export interface ErasureStatus {
  /** `none` when the user never filed one, else the latest request's state. */
  state: string;
  /** End of the grace period as an ISO time; null when there is no request. */
  graceUntil: string | null;
}

const ErasureBody = z.object({ state: z.string(), grace_until: z.string().nullable() });

/** The two erasure routes an account in `erasure_pending` may still call. */
export interface AccountErasureApi {
  /** Reads the latest request. */
  getStatus(): Promise<ErasureStatus>;
  /**
   * Cancels the pending request (DELETE). Rejects with an ApiError: `step_up_required` when the
   * sign-in is not fresh, reason `no_pending_request` (404) when nothing can be cancelled.
   */
  cancel(): Promise<void>;
}

/**
 * Creates the account erasure client.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function accountErasureApi(config: ApiConfig): AccountErasureApi {
  const url = `${config.apiUrl}/v1/account/erasure`;
  return {
    getStatus: async () => {
      const body = ErasureBody.parse(await send<unknown>(config, url));
      return { state: body.state, graceUntil: body.grace_until };
    },
    cancel: async () => {
      await send<unknown>(config, url, undefined, 'DELETE');
    },
  };
}
