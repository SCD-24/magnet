import {
  SPAWN_SUBAGENT_TOOL_REF,
  type AgentTool,
  type RunContext,
} from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { environmentBlock } from './environment-block.js';
import { COMPLEXITY_GUIDANCE } from './environment-rules.js';

const base: RunContext = { turns: [], memoryItems: [] };

function tool(toolId: string, action: string): AgentTool {
  return {
    ...{ modelName: `${toolId}_${action}`, toolRef: `${toolId}@1:${action}`, toolId, action },
    ...{ version: 1, description: '', inputSchema: {}, destination: '', credentialHandle: '' },
  };
}

describe('environmentBlock complexity', () => {
  it('gives the complexity hint only when spawn_subagent is offered', () => {
    const spawn = { ...tool('magnet', 'spawn_subagent'), toolRef: SPAWN_SUBAGENT_TOOL_REF };
    const exec = tool('computer', 'exec');
    expect(environmentBlock({ tools: [spawn], context: base })).toContain(COMPLEXITY_GUIDANCE);
    expect(environmentBlock({ tools: [exec], context: base })).not.toContain(COMPLEXITY_GUIDANCE);
  });
});
