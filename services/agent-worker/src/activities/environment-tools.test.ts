import type { AgentTool } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { missingLines, toolLines } from './environment-tools.js';

function tool(toolId: string, action: string): AgentTool {
  return {
    ...{ modelName: `${toolId}__${action}`, toolRef: `${toolId}@1:${action}`, toolId, action },
    ...{ version: 1, description: '', inputSchema: {}, destination: '', credentialHandle: '' },
  };
}

describe('environment tool lines', () => {
  it('never lists a setup-only tool as not available, but lists work_item (a default)', () => {
    expect(missingLines([])).toEqual([
      'You have no computer.',
      'Not available: web_fetch, web_search, files, routines, skills, secrets, rooms, memory, resolve_link, linkedin_jobs, work_item.',
    ]);
  });

  it('never lists the opt-in ask_user tool as not available, held or not (#958)', () => {
    expect(missingLines([]).join('\n')).not.toContain('ask_user');
    expect(missingLines([tool('ask_user', 'ask')]).join('\n')).not.toContain('ask_user');
  });

  it('tells an agent without the memory tool that memory is not available', () => {
    for (const tools of [[], [tool('files', 'read')], [tool('plan', 'show')]]) {
      expect(missingLines(tools).join('\n')).toMatch(/\bmemory\b/);
    }
  });

  it('lists the plan tool under the tools an agent has when it holds plan actions', () => {
    const lines = toolLines([tool('plan', 'create'), tool('plan', 'show')]);
    expect(lines).toEqual(['Tools you have:', '- plan: create, show']);
  });
});
