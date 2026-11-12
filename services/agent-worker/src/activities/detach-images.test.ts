import { describe, expect, it } from 'vitest';
import type { ModelBlock, ModelMessage } from '@magnet/runtime-contracts';
import {
  keepRecentImages,
  keepRecentImagesInBatches,
  IMAGE_DETACHED_TEXT,
} from './detach-images.js';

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

describe('keepRecentImagesInBatches', () => {
  const shots = (n: number): ModelMessage[] =>
    Array.from({ length: n }, (_, i) => ({ role: 'user', blocks: [screenshot(`s${i + 1}`)] }));
  const attached = (out: ModelMessage[]) =>
    out.flatMap((m) => m.blocks).filter((b) => b.type === 'tool_result' && b.parts !== undefined)
      .length;

  it('keeps every image until the count reaches keepLast + batch', () => {
    for (const n of [1, 2, 3, 5])
      expect(keepRecentImagesInBatches(shots(n), 2, 4)).toEqual(shots(n));
  });

  it('detaches all but the newest keepLast at once when the count reaches keepLast + batch', () => {
    const out = keepRecentImagesInBatches(shots(6), 2, 4);
    expect(out.slice(0, 4)).toEqual(
      ['s1', 's2', 's3', 's4'].map((id) => ({ role: 'user', blocks: [detached(id)] })),
    );
    expect(out.slice(4)).toEqual(shots(6).slice(4));
  });

  it('leaves the messages before the newest unchanged between batch points', () => {
    for (let n = 6; n < 9; n++) {
      const now = keepRecentImagesInBatches(shots(n), 2, 4);
      const next = keepRecentImagesInBatches(shots(n + 1), 2, 4);
      expect(next.slice(0, n)).toEqual(now);
    }
    expect(attached(keepRecentImagesInBatches(shots(9), 2, 4))).toBe(5);
    expect(attached(keepRecentImagesInBatches(shots(10), 2, 4))).toBe(2);
  });
});
