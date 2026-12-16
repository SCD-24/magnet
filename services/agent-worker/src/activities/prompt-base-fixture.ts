/**
 * Test helper: the two `<your_environment>` blocks the model sees, the shared base from the tools
 * alone and then the agent's own, so a test can read both as one text. Not used by the worker.
 */
import { environmentBlock, type EnvironmentInput } from './environment-block.js';
import { sharedBaseBlock } from './prompt-base.js';

/**
 * Both environment blocks, base first, joined with a line break.
 * @param input - what `environmentBlock` takes.
 * @returns the base, then the agent's block when it has one.
 */
export function bothBlocks(input: EnvironmentInput): string {
  return [sharedBaseBlock(input.tools), environmentBlock(input)].filter((s) => s !== '').join('\n');
}
