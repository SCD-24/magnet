import {
  ReviewSummary,
  SkillProposal,
  SkillProposalAccept,
  SkillProposalList,
  type SkillProposalListStatus,
} from '@magnet/api-contract';
import { send, type ApiConfig } from '../api';

/** One proposal an agent filed, as the review routes return it. */
export type ProposalItem = SkillProposal;
/** The user's edited texts sent with Accept; an omitted field keeps the proposal's text. */
export type ProposalEdits = SkillProposalAccept;

/** Calls of the review API (`/v1/me/skill-proposals`, `/v1/me/review/summary`). Failures reject with an ApiError. */
export interface ReviewApi {
  /** The proposals, newest first; only the pending ones unless `status` is `all`. */
  list(status?: SkillProposalListStatus): Promise<ProposalItem[]>;
  /** One proposal, with the skill's current texts for the diff. */
  get(id: string): Promise<ProposalItem>;
  /**
   * Accepts a pending proposal, with the user's edits when given; resolves with the decided
   * proposal. 409 `base_changed`, `key_taken`, `skill_gone` or `already_decided` refuse it.
   */
  accept(id: string, edits?: ProposalEdits): Promise<ProposalItem>;
  /** Rejects a pending proposal; 409 `already_decided` refuses it. */
  reject(id: string): Promise<ProposalItem>;
  /** How many proposals wait for review. */
  summary(): Promise<ReviewSummary>;
}

/**
 * Builds the review client; bodies and responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function reviewApi(config: ApiConfig): ReviewApi {
  const base = `${config.apiUrl}/v1/me/skill-proposals`;
  const url = (id: string): string => `${base}/${encodeURIComponent(id)}`;
  return {
    list: async (status) => {
      const query = status ? `?status=${encodeURIComponent(status)}` : '';
      return SkillProposalList.parse(await send(config, `${base}${query}`)).proposals;
    },
    get: async (id) => SkillProposal.parse(await send(config, url(id))),
    accept: async (id, edits) =>
      SkillProposal.parse(
        await send(config, `${url(id)}/accept`, SkillProposalAccept.parse(edits ?? {})),
      ),
    reject: async (id) => SkillProposal.parse(await send(config, `${url(id)}/reject`, {})),
    summary: async () =>
      ReviewSummary.parse(await send(config, `${config.apiUrl}/v1/me/review/summary`)),
  };
}
