import { CreateFeedback, FeedbackReport } from '@magnet/api-contract';
import { z } from 'zod';
import { send, withQuery, type ApiConfig } from './api';

/** Paging options of GET /v1/admin/feedback. */
export interface AdminFeedbackQuery {
  /** Page size, 1..200; the server reads 50 when absent. */
  limit?: number;
  /** The previous page's `nextBefore`. */
  before?: string;
}

/** One page of feedback reports, newest first. */
export interface AdminFeedbackPage {
  reports: FeedbackReport[];
  /** Send as `before` for the next, older page; null at the end. */
  nextBefore: string | null;
}

const CreatedFeedback = z.object({ id: z.string().min(1) });
const AdminFeedbackPageBody = z.object({
  reports: z.array(FeedbackReport),
  nextBefore: z.string().min(1).nullable(),
});

/** The feedback calls: filing a report and the admin list. */
export interface FeedbackApi {
  /**
   * Files a report (201 `{id}`). Rejects with a ZodError, without calling the API, when the body
   * breaks the contract, and with an ApiError whose reason is `rate_limited` (429) after ten
   * reports in an hour.
   */
  createFeedback(input: CreateFeedback): Promise<{ id: string }>;
  /** One page of every user's reports (admin only); rejects with an ApiError otherwise. */
  listAdminFeedback(query?: AdminFeedbackQuery): Promise<AdminFeedbackPage>;
}

/**
 * Creates the feedback client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the feedback client.
 */
export function feedbackApi(config: ApiConfig): FeedbackApi {
  return {
    createFeedback: async (input) =>
      CreatedFeedback.parse(
        await send<unknown>(config, `${config.apiUrl}/v1/feedback`, CreateFeedback.parse(input)),
      ),
    listAdminFeedback: async (query = {}) =>
      AdminFeedbackPageBody.parse(
        await send<unknown>(config, withQuery(`${config.apiUrl}/v1/admin/feedback`, query)),
      ),
  };
}
