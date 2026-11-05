import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import { describe, expect, it } from 'vitest';
import { fakePool } from '@magnet/db/testing';
import type { ComputerClient } from '../computer/client.js';
import type { GuardClient } from '../guard/client.js';
import { computerTool } from './step-computer-harness.js';
import { runToolUses, TOOL_UNAVAILABLE_TEXT } from './tools.js';
import type { ToolContext, ToolUseBlock } from './tools.js';

const use = {
  type: 'tool_use',
  id: 'u1',
  name: 'computer_click',
  input: { a: 1 },
} as ToolUseBlock;

/** The first proposal is an ALLOW whose execution the runtime rejects as expired; re-proposals run `later`. */
function setup(later: () => Promise<never>): ToolContext {
  let proposals = 0;
  const guard = {
    proposeAction: () => {
      proposals += 1;
      if (proposals > 1) return later();
      return Promise.resolve(
        create(ActionOutcomeSchema, {
          outcome: Outcome.ALLOW,
          decisionId: 'dec1',
          executionToken: 'tok1',
        }),
      );
    },
  } as unknown as GuardClient;
  const computer: ComputerClient = {
    executeComputerAction: () =>
      Promise.reject(new ConnectError('decision_expired', Code.FailedPrecondition)),
    executeFileAction: () => Promise.reject(new Error('unexpected executeFileAction')),
  };
  return {
    taskId: 't1',
    userId: 'u1',
    agentId: 'a1',
    definitionVersion: 'v1',
    tools: [computerTool],
    guardFor: () => guard,
    computer,
    newRequestId: () => 'req1',
    pool: fakePool().pool,
    gateEnforced: () => Promise.resolve(false),
  };
}

describe('re-proposing an expired computer decision', () => {
  it('returns the tool-unavailable result when the SVID is gone on re-propose', async () => {
    const svid = ApplicationFailure.nonRetryable('no svid', WORKER_FAILURE_TYPES.missingAgentSvid);
    const batch = await runToolUses(
      setup(() => Promise.reject(svid)),
      [use],
    );
    expect(batch.results).toEqual([
      { type: 'tool_result', toolUseId: 'u1', content: TOOL_UNAVAILABLE_TEXT, isError: true },
    ]);
  });

  it('rethrows other errors from the re-propose', async () => {
    const boom = new Error('boom');
    await expect(
      runToolUses(
        setup(() => Promise.reject(boom)),
        [use],
      ),
    ).rejects.toBe(boom);
  });
});
