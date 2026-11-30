import type { ModelBlock } from '@magnet/runtime-contracts';

/** Content block sent to the gateway. */
export type BlockInit =
  | { block: { case: 'text'; value: string } }
  | { block: { case: 'toolUse'; value: { id: string; name: string; inputJson: string } } }
  | { block: { case: 'reasoning'; value: { provider: string; text: string; opaqueState: string } } }
  | {
      block: {
        case: 'toolResult';
        value: {
          toolUseId: string;
          content: string;
          isError: boolean;
          parts?: {
            part:
              | { case: 'text'; value: string }
              | { case: 'image'; value: { mediaType: string; dataBase64: string } };
          }[];
        };
      };
    };

/**
 * Convert a model block to the gateway's content block.
 * @param b - the model block.
 * @returns the gateway block; tool-result parts are passed on when present.
 */
export function toBlockInit(b: ModelBlock): BlockInit {
  if (b.type === 'text') return { block: { case: 'text', value: b.text } };
  if (b.type === 'tool_use') {
    const value = { id: b.id, name: b.name, inputJson: JSON.stringify(b.input) };
    return { block: { case: 'toolUse', value } };
  }
  const { toolUseId, content, isError, parts } = b;
  if (parts === undefined) {
    return { block: { case: 'toolResult', value: { toolUseId, content, isError } } };
  }
  const protoParts = parts.map((p) => ({
    part:
      p.type === 'text'
        ? ({ case: 'text', value: p.text } as const)
        : ({ case: 'image', value: { mediaType: p.mediaType, dataBase64: p.dataBase64 } } as const),
  }));
  return {
    block: { case: 'toolResult', value: { toolUseId, content, isError, parts: protoParts } },
  };
}
