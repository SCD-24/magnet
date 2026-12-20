import { environmentBlock, type EnvironmentInput } from './environment-block.js';
import { sharedBaseBlock } from './prompt-base.js';

export function bothBlocks(input: EnvironmentInput): string {
  return [sharedBaseBlock(input.tools), environmentBlock(input)].filter((s) => s !== '').join('\n');
}
