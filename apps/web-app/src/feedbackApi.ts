import { CreateFeedback, FeedbackReport } from '@magnet/api-contract';
import { z } from 'zod';
import { send, withQuery, type ApiConfig } from './api';

export interface AdminFeedbackQuery {
  limit?: number;
  before?: string;
}

export interface AdminFeedbackPage {
  reports: FeedbackReport[];
  nextBefore: string | null;
}

const CreatedFeedback = z.object({ id: z.string().min(1) });
const AdminFeedbackPageBody = z.object({
  reports: z.array(FeedbackReport),
  nextBefore: z.string().min(1).nullable(),
});

export interface FeedbackApi {
  createFeedback(input: CreateFeedback): Promise<{ id: string }>;
  listAdminFeedback(query?: AdminFeedbackQuery): Promise<AdminFeedbackPage>;
}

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
