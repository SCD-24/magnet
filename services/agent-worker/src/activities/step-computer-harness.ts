import type { ConnectError } from '@connectrpc/connect';
import type { AgentTool } from '@magnet/runtime-contracts';
import type { ComputerClient, ExecuteInput } from '../computer/client.js';
import type { harness } from './step-harness.js';

/** Computer tool fixtures shared by the step-computer suites. */
export const computerTool: AgentTool = {
  modelName: 'computer_click',
  toolRef: 'computer@1:click',
  toolId: 'c',
  version: 1,
  action: 'click',
  description: 'clicks',
  inputSchema: { type: 'object' },
  destination: 'desktop',
  credentialHandle: 'cred',
};

/** A computer runtime that records its calls and returns `result` (or rejects with it). */
export function fake(result: string | ConnectError, contentType = '') {
  const calls: ExecuteInput[] = [];
  const client: ComputerClient = {
    executeComputerAction: (i) => {
      calls.push(i);
      if (typeof result !== 'string') return Promise.reject(result);
      return Promise.resolve({
        status: 'ok',
        result: new TextEncoder().encode(result),
        contentType,
        alreadyExecuted: false,
      });
    },
    executeFileAction: () => Promise.reject(new Error('unexpected executeFileAction')),
  };
  return { client, calls };
}

/** The tool_result block the step sent to the model in its second request. */
export function toolResult(h: ReturnType<typeof harness>) {
  return h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as {
    content: string;
    isError: boolean;
    parts?: { part: { case: string; value: unknown } }[];
  };
}
