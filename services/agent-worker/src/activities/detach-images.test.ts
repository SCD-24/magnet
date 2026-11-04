import { describe, expect, it } from 'vitest';
import type { ModelBlock, ModelMessage } from '@magnet/runtime-contracts';
import { keepRecentImages, IMAGE_DETACHED_TEXT } from './detach-images.js';

const screenshot = (id: string): ModelBlock => ({
  type: 'tool_result',
  toolUseId: id,
  content: 'screen text',
  isError: false,
  parts: [
    { type: 'text', text: 'screen text' },
    { type: 'image', mediaType: 'image/png', dataBase64: `png-${id}` },
  ],
});

const detached = (id: string): ModelBlock => ({
  type: 'tool_result',
  toolUseId: id,
  content: IMAGE_DETACHED_TEXT,
  isError: false,
});

const plainResult: ModelBlock = {
  type: 'tool_result',
  toolUseId: 'plain',
  content: 'ok',
  isError: false,
};

const history: ModelMessage[] = [
  { role: 'user', blocks: [{ type: 'text', text: 'task' }] },
  { role: 'assistant', blocks: [{ type: 'tool_use', id: 's1', name: 'shot', input: {} }] },
  { role: 'user', blocks: [screenshot('s1')] },
  { role: 'assistant', blocks: [{ type: 'text', text: 'looking' }] },
  { role: 'user', blocks: [screenshot('s2'), plainResult] },
  { role: 'assistant', blocks: [{ type: 'tool_use', id: 's3', name: 'shot', input: {} }] },
  { role: 'user', blocks: [screenshot('s3')] },
  { role: 'user', blocks: [screenshot('s4')] },
];

describe('the detached marker', () => {
  it('says image and tells how to see a screenshot or a viewed file again', () => {
    expect(IMAGE_DETACHED_TEXT).toContain('image');
    expect(IMAGE_DETACHED_TEXT).toContain('new screenshot');
    expect(IMAGE_DETACHED_TEXT).toContain('files view');
  });
});

describe('keepRecentImages', () => {
  it('keeps the newest two screenshots and detaches the older two', () => {
    expect(keepRecentImages(history, 2)).toEqual([
      history[0],
      history[1],
      { role: 'user', blocks: [detached('s1')] },
      history[3],
      { role: 'user', blocks: [detached('s2'), plainResult] },
      history[5],
      history[6],
      history[7],
    ]);
  });

  it('leaves non-image blocks as the same objects', () => {
    const out = keepRecentImages(history, 2);
    expect(out[0]).toBe(history[0]);
    expect(out[3]).toBe(history[3]);
    expect(out[4]?.blocks[1]).toBe(plainResult);
  });

  it('keeps every image when keepLast is at least the image count', () => {
    expect(keepRecentImages(history, 4)).toEqual(history);
  });

  it('does not mutate the conversation it is given', () => {
    const before = structuredClone(history);
    keepRecentImages(history, 2);
    expect(history).toEqual(before);
  });
});
