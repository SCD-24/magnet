import type { RunAgentStepInput } from '@magnet/runtime-contracts';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const input: RunAgentStepInput = {
  taskId: ID,
  userId: ID,
  agentId: ID,
  threadId: ID,
  userText: 'hi',
  instructions: 'be nice',
  modelClass: 'coordinator',
  tools: [],
  definitionVersion: '',
  context: {
    turns: [
      { role: 'user', text: 'a', createdAt: 'x' },
      { role: 'agent', text: 'b', createdAt: 'y' },
    ],
    memoryItems: [{ kind: 'fact', content: 'likes tea', scope: 'user' }],
  },
};
