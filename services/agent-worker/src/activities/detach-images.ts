import type { ModelBlock, ModelMessage, ToolResultModelBlock } from '@magnet/runtime-contracts';

/** What replaces an image (a screenshot or a viewed file) once it leaves the activity run that got it. */
export const IMAGE_DETACHED_TEXT =
  '[An image was shown here earlier; it is no longer attached. To see it again, take a new screenshot if it showed the desktop, or repeat the files view call if it was a file.]';

/**
 * A tool result with any image dropped: one carrying an image becomes the detached marker.
 * Image bytes stay inside the activity run that produced them; they never reach the workflow
 * (Temporal payloads and history) or the checkpoint.
 * @param block - a tool_result block.
 * @returns the block, or a copy without its parts.
 */
export function detachImages(block: ToolResultModelBlock): ToolResultModelBlock {
  if (block.parts?.some((p) => p.type === 'image') !== true) return block;
  const detached = { ...block, content: IMAGE_DETACHED_TEXT };
  delete detached.parts;
  return detached;
}

function detachBlock(block: ModelBlock): ModelBlock {
  return block.type === 'tool_result' ? detachImages(block) : block;
}

/**
 * The conversation with every image replaced by the detached marker.
 * @param messages - the conversation.
 * @returns copies of the messages that carried an image; the others unchanged.
 */
export function detachMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.map((m) =>
    m.blocks.some((b) => detachBlock(b) !== b) ? { ...m, blocks: m.blocks.map(detachBlock) } : m,
  );
}

/** Detaches the images in one message's blocks, spending `keep.left` on the newest first. */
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

/**
 * The conversation with all but the newest `keepLast` images replaced by the detached marker.
 * Newest means latest in the conversation; non-image blocks are kept as they are.
 * @param messages - the conversation; not mutated.
 * @param keepLast - how many of the newest images stay attached.
 * @returns copies of the messages that lost an image; the others unchanged.
 */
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

/** How many images in the conversation are still attached. */
function attachedCount(messages: readonly ModelMessage[]): number {
  return messages.reduce((n, m) => n + m.blocks.filter((b) => detachBlock(b) !== b).length, 0);
}

/**
 * The conversation with older images detached in batches, so the messages before the newest stay
 * byte-identical from call to call and a provider's prompt cache keeps matching. Images stay
 * attached until `keepLast + batch` are attached; then all but the newest `keepLast` are detached
 * at once. Stateless: the count of attached images decides where the boundary is.
 * @param messages - the conversation; not mutated.
 * @param keepLast - how many of the newest images stay attached after a batch.
 * @param batch - how many more images may arrive before the next batch is detached.
 * @returns copies of the messages that lost an image; the others unchanged.
 */
export function keepRecentImagesInBatches(
  messages: readonly ModelMessage[],
  keepLast: number,
  batch: number,
): ModelMessage[] {
  const count = attachedCount(messages);
  const detach = batch * Math.floor(Math.max(0, count - keepLast) / batch);
  return keepRecentImages(messages, count - detach);
}
