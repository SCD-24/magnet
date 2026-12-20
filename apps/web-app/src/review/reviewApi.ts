import {
  ReviewSummary,
  SkillProposal,
  SkillProposalAccept,
  SkillProposalList,
  type SkillProposalListStatus,
} from '@magnet/api-contract';
import { send, type ApiConfig } from '../api';

export type ProposalItem = SkillProposal;
export type ProposalEdits = SkillProposalAccept;

export interface ReviewApi {
  list(status?: SkillProposalListStatus): Promise<ProposalItem[]>;
  get(id: string): Promise<ProposalItem>;
  accept(id: string, edits?: ProposalEdits): Promise<ProposalItem>;
  reject(id: string): Promise<ProposalItem>;
  summary(): Promise<ReviewSummary>;
}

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
