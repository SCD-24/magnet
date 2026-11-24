import { describe, expect, it } from 'vitest';
import { allow, base, harness, textRes, useRes } from './step-harness.js';
import { HISTORY_MAX_CHARS } from './history-trim.js';
import type { GenerateRequest } from './step.js';

const ROUNDS = 60;
const RESULT_CHARS = 20_000;

/** Characters of tool results in a request, the way the gateway receives them. */
function resultChars(req: GenerateRequest | undefined): number {
  return (req?.messages ?? [])
    .flatMap((m) => m.blocks ?? [])
    .reduce((n, b) => n + (b.block.case === 'toolResult' ? b.block.value.content.length : 0), 0);
}

const resultBlocks = (req: GenerateRequest | undefined) =>
  (req?.messages ?? []).flatMap((m) => m.blocks ?? []).filter((b) => b.block.case === 'toolResult');
const toolUses = (req: GenerateRequest | undefined) =>
  (req?.messages ?? []).flatMap((m) => m.blocks ?? []).filter((b) => b.block.case === 'toolUse');

describe('runAgentStep history trimming (#847)', () => {
  const long = () =>
    harness(
      [...Array.from({ length: ROUNDS }, () => useRes('echo')), textRes('done')],
      [allow('r'.repeat(RESULT_CHARS))],
    );

  it('keeps the request history inside the limit over a very long step, and still replies', async () => {
    const h = long();
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('replied');
    expect(h.requests).toHaveLength(ROUNDS + 1);
    // Untrimmed, the last request would carry ROUNDS results of at least RESULT_CHARS each.
    const untrimmed = ROUNDS * RESULT_CHARS;
    expect(untrimmed).toBeGreaterThan(HISTORY_MAX_CHARS * 2);
    const worst = Math.max(...h.requests.map(resultChars));
    expect(worst).toBeLessThanOrEqual(HISTORY_MAX_CHARS + HISTORY_MAX_CHARS / 4 + RESULT_CHARS * 2);
  });

  it('keeps every tool_use paired with its tool_result when it drops old results', async () => {
    const h = long();
    await h.acts.runAgentStep(base);
    const last = h.requests.at(-1);
    expect(resultBlocks(last)).toHaveLength(ROUNDS);
    expect(toolUses(last)).toHaveLength(ROUNDS);
    const contents = resultBlocks(last).map((b) =>
      b.block.case === 'toolResult' ? b.block.value.content : '',
    );
    expect(contents[0]).toContain('[A tool result of');
    expect(contents.at(-1)).not.toContain('[A tool result of');
  });

  it('sends a short step unchanged', async () => {
    const h = harness([useRes('echo'), useRes('echo'), textRes('done')], [allow('ok')]);
    await h.acts.runAgentStep(base);
    expect(JSON.stringify(h.requests.at(-1))).not.toContain('[A tool result of');
  });
});
