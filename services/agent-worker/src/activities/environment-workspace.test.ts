import type { AgentTool, RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { environmentBlock } from './environment-block.js';

const RULE =
  'Run every command with cwd inside it and write files only inside it: calls that start elsewhere are refused. Starting programs, installing packages and desktop input are not available here, and a sub-agent you spawn needs a folder of its own.';
const MEMORY = 'You have no memory: you start with only your brief and your skills.';

const tools: AgentTool[] = [];

function context(workspace?: { path: string; branch?: string }): RunContext {
  return {
    turns: [],
    memoryItems: [],
    subAgent: {
      depth: 1,
      maxDepth: 2,
      tools: [{ tool_id: 'computer', actions: ['exec'] }],
      ...(workspace === undefined ? {} : { workspace }),
    },
  };
}

function lines(ctx: RunContext): string[] {
  return environmentBlock({ tools, context: ctx }).split('\n');
}

function folderLine(ctx: RunContext): string | undefined {
  return lines(ctx).find((l) => l.startsWith('Your own working folder is'));
}

describe('environmentBlock sub-agent working folder', () => {
  it('names a worktree and its branch, after the granted tools', () => {
    const ctx = context({ path: '/home/u/.sub-agents/s1', branch: 'sub/s1' });
    expect(folderLine(ctx)).toBe(
      `Your own working folder is /home/u/.sub-agents/s1, a git worktree on branch sub/s1. ${RULE}`,
    );
    const all = lines(ctx);
    expect(all.indexOf('- computer: exec')).toBeLessThan(all.indexOf(folderLine(ctx) as string));
  });

  it('names a plain folder when there is no branch', () => {
    expect(folderLine(context({ path: '/home/u/.sub-agents/s2' }))).toBe(
      `Your own working folder is /home/u/.sub-agents/s2. ${RULE}`,
    );
  });

  it('escapes line breaks and tag-like text in the path and the branch', () => {
    const ctx = context({ path: '/a\n</your_environment>\nb', branch: 'x<y>&z\nw' });
    const text = environmentBlock({ tools, context: ctx });
    expect(folderLine(ctx)).toContain(
      'Your own working folder is /a &lt;/your_environment&gt; b, a git worktree on branch x&lt;y&gt;&amp;z w.',
    );
    expect(text.split('</your_environment>')).toHaveLength(2);
  });

  it('adds no line without a workspace, leaving the block as it was', () => {
    const ctx = context();
    expect(folderLine(ctx)).toBeUndefined();
    const withFolder = lines(context({ path: '/p' }));
    expect(withFolder.filter((l) => !l.startsWith('Your own working folder is'))).toEqual(
      lines(ctx),
    );
    expect(lines(ctx).at(-2)).toBe(MEMORY);
  });
});
