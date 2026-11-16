import type { AgentTool, RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { environmentBlock } from './environment-block.js';
import {
  APPROVAL_LINE,
  BROWSER_RULES,
  EXEC_REGISTRIES_RULE,
  EXEC_RULES,
  EXEC_SAFE_RULE,
  PROGRAM_RULES,
  RUN_JOB_RULE,
} from './environment-rules.js';

const base: RunContext = { turns: [], memoryItems: [] };

function tool(toolId: string, action: string): AgentTool {
  return {
    ...{ modelName: `${toolId}_${action}`, toolRef: `${toolId}@1:${action}`, toolId, action },
    ...{ version: 1, description: '', inputSchema: {}, destination: '', credentialHandle: '' },
  };
}

const exec = tool('computer', 'exec');
const runJob = tool('computer', 'run_job');

describe('environmentBlock exec options and run_job', () => {
  it('gives the safe and registries rules with exec, and run_job only when it is offered', () => {
    const block = environmentBlock({ tools: [exec], context: base });
    expect(block).toContain(EXEC_SAFE_RULE);
    expect(block).toContain(EXEC_REGISTRIES_RULE);
    expect(block).not.toContain(RUN_JOB_RULE);
    expect(environmentBlock({ tools: [exec, runJob], context: base })).toContain(RUN_JOB_RULE);
  });

  it('orders the computer rules exec, browser, program, safe, registries, run_job, approval', () => {
    const block = environmentBlock({ tools: [exec, runJob], context: base });
    const order = [
      EXEC_RULES,
      BROWSER_RULES,
      PROGRAM_RULES,
      EXEC_SAFE_RULE,
      EXEC_REGISTRIES_RULE,
      RUN_JOB_RULE,
      APPROVAL_LINE,
    ].map((rule) => block.indexOf(rule));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('says none of them without the computer tool', () => {
    const block = environmentBlock({ tools: [tool('files', 'read')], context: base });
    for (const rule of [EXEC_SAFE_RULE, EXEC_REGISTRIES_RULE, RUN_JOB_RULE]) {
      expect(block).not.toContain(rule);
    }
  });
});
