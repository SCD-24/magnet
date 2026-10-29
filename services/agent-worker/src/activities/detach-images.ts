import type { ModelBlock, ModelMessage, ToolResultModelBlock } from '@magnet/runtime-contracts';

/** What replaces a screenshot once it leaves the activity run that took it. */
export const SCREENSHOT_DETACHED_TEXT =
  '[A screenshot was taken here earlier; the image is no longer attached. Take a new screenshot to see the desktop.]';

/**
 * A tool result with any image dropped: one carrying an image becomes the detached marker.
 * Image bytes stay inside the activity run that produced them; they never reach the workflow
 * (Temporal payloads and history) or the checkpoint.
 * @param block - a tool_result block.
 * @returns the block, or a copy without its parts.
 */
export function detachImages(block: ToolResultModelBlock): ToolResultModelBlock {
  if (block.parts?.some((p) => p.type === 'image') !== true) return block;
  const detached = { ...block, content: SCREENSHOT_DETACHED_TEXT };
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
