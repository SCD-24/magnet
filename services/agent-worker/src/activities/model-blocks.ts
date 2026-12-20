import type { ModelBlock } from '@magnet/runtime-contracts';

export interface ResponseBlock {
  block:
    | { case: 'text'; value: string }
    | { case: 'toolUse'; value: { id: string; name: string; inputJson: string } }
    | { case: string | undefined; value?: unknown };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function toModelBlocks(blocks: ResponseBlock[] | undefined, text: string): ModelBlock[] {
  const out: ModelBlock[] = [];
  for (const { block } of blocks ?? []) {
    if (block.case === 'text') out.push({ type: 'text', text: block.value as string });
    if (block.case === 'toolUse') {
      const v = block.value as { id: string; name: string; inputJson: string };
      out.push({ type: 'tool_use', id: v.id, name: v.name, input: parseJson(v.inputJson) });
    }
  }
  return out.length === 0 && text !== '' ? [{ type: 'text', text }] : out;
}
