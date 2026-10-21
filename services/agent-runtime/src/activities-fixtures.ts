import { vi } from 'vitest';

export const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
export const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

export const memory = {
  buildContext: vi.fn().mockResolvedValue({
    turns: [{ role: 'user', text: 'hi', createdAt: 't' }],
    memoryItems: [{ kind: 'fact', content: 'c', scope: 's' }],
  }),
};
export const agents = {
  getAgent: vi.fn().mockResolvedValue({ instructions: 'be nice', modelClass: 'triage' }),
};

export const tools = { describeTools: vi.fn().mockResolvedValue({ tools: [] }) };
