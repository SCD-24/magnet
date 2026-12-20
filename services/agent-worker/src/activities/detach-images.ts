import type { ModelBlock, ModelMessage, ToolResultModelBlock } from '@magnet/runtime-contracts';

export const IMAGE_DETACHED_TEXT =
  '[An image was shown here earlier; it is no longer attached. To see it again, take a new screenshot if it showed the desktop, or repeat the files view call if it was a file.]';

export function detachImages(block: ToolResultModelBlock): ToolResultModelBlock {
  if (block.parts?.some((p) => p.type === 'image') !== true) return block;
  const detached = { ...block, content: IMAGE_DETACHED_TEXT };
  delete detached.parts;
  return detached;
}

function detachBlock(block: ModelBlock): ModelBlock {
  return block.type === 'tool_result' ? detachImages(block) : block;
}

export function detachMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.map((m) =>
    m.blocks.some((b) => detachBlock(b) !== b) ? { ...m, blocks: m.blocks.map(detachBlock) } : m,
  );
}

function trimBlocks(blocks: readonly ModelBlock[], keep: { left: number }): ModelBlock[] {
  const newestFirst = [...blocks].reverse().map((b) => {
    const detached = detachBlock(b);
    if (detached === b) return b;
    if (keep.left > 0) {
      keep.left -= 1;
      return b;
    }
    return detached;
  });
  return newestFirst.reverse();
}

export function keepRecentImages(
  messages: readonly ModelMessage[],
  keepLast: number,
): ModelMessage[] {
  const keep = { left: keepLast };
  const newestFirst = [...messages].reverse().map((m) => {
    const blocks = trimBlocks(m.blocks, keep);
    return blocks.some((b, i) => b !== m.blocks[i]) ? { ...m, blocks } : m;
  });
  return newestFirst.reverse();
}

function attachedCount(messages: readonly ModelMessage[]): number {
  return messages.reduce((n, m) => n + m.blocks.filter((b) => detachBlock(b) !== b).length, 0);
}

export function keepRecentImagesInBatches(
  messages: readonly ModelMessage[],
  keepLast: number,
  batch: number,
): ModelMessage[] {
  const count = attachedCount(messages);
  const detach = batch * Math.floor(Math.max(0, count - keepLast) / batch);
  return keepRecentImages(messages, count - detach);
}
