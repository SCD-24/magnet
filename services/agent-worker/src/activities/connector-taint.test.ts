import { describe, expect, it } from 'vitest';
import type { AgentTool, GateMode, ToolResultModelBlock } from '@magnet/runtime-contracts';
import { createGateModeCache, type GateScope } from '../guard/gate-mode.js';
import { markConnectorResult } from './taint.js';

const MODES: GateMode[] = ['off', 'shadow', 'enforce'];

/** A gate scope answering with the given Guard mode, through the real mode cache. */
const gateIn = (mode: GateMode): GateScope => ({
  gateEnforced: () => createGateModeCache()('agent', () => Promise.resolve(mode)),
});

const connectorTool = (over: Partial<AgentTool>): AgentTool => ({
  modelName: 'files__run',
  toolRef: 'files@1:run',
  toolId: 'files',
  version: 1,
  action: 'run',
  description: 'connector',
  inputSchema: { type: 'object' },
  destination: '',
  credentialHandle: '',
  destinationArg: 'url',
  ...over,
});

const mcpTool = (risk: string): AgentTool =>
  connectorTool({
    modelName: 'mail__send',
    toolRef: 'mcp_SRV_send@1:run',
    toolId: 'mcp_SRV_send',
    risk,
  });

const okResult: ToolResultModelBlock = {
  type: 'tool_result',
  toolUseId: 'u1',
  content: 'sent',
  isError: false,
};
const settled = { result: okResult };
const input = { url: 'https://mcp.example/send' };

describe('markConnectorResult MCP taint', () => {
  it.each(MODES)(
    'taints a read and a write MCP result with origin and web in %s mode',
    async (mode) => {
      for (const risk of ['read', 'write']) {
        const out = await markConnectorResult(gateIn(mode), mcpTool(risk), input, settled);
        expect(out.result.taint).toEqual(['web']);
        expect(out.result.origin).toEqual([
          { host: 'mcp.example', firstSeen: expect.any(String), via: 'mail__send' },
        ]);
      }
    },
  );

  it.each(MODES)('leaves a failed MCP result untouched in %s mode', async (mode) => {
    const failed = { result: { ...okResult, isError: true } };
    const out = await markConnectorResult(gateIn(mode), mcpTool('read'), input, failed);
    expect(out).toBe(failed);
  });
});

describe('markConnectorResult non-MCP connector', () => {
  it.each([
    ['off', []],
    ['shadow', []],
    ['enforce', ['web']],
  ] as const)('taints a read connector result only in enforce, here %s', async (mode, taint) => {
    const out = await markConnectorResult(
      gateIn(mode),
      connectorTool({ risk: 'read' }),
      input,
      settled,
    );
    expect(out.result.taint ?? []).toEqual(taint);
  });

  it.each(MODES)('returns a write connector result as is in %s mode', async (mode) => {
    const out = await markConnectorResult(
      gateIn(mode),
      connectorTool({ risk: 'write' }),
      input,
      settled,
    );
    expect(out).toBe(settled);
  });
});
