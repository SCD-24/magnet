import { describe, expect, it, vi } from 'vitest';
import {
  MARKER_END,
  MARKER_START,
  blockData,
  parseBlock,
  renderBlock,
  spliceBlock,
  type GateResult,
  type RunnerResult,
} from '../scripts/gate.mjs';
import { main as verifyMain, verifyBody, verifyPr } from '../scripts/gate-verify.mjs';
import { OTHER, SHA, harness, run, type Setup } from './gate-harness.js';

describe('PR block', () => {
  const resultOf = async (setup: Setup = {}): Promise<GateResult> => {
    const out = await run(harness(setup));
    return out.result as GateResult;
  };

  it('renders the full sha on the first line and parses back to the same data', async () => {
    const result = await resultOf({ failOn: 'pnpm typecheck', failCode: 2 });
    const block = renderBlock(result);
    const lines = block.split('\n');
    expect(lines[0]).toBe(MARKER_START);
    expect(lines[1]).toContain(SHA);
    expect(lines[1]).toContain('FAIL');
    expect(lines.at(-1)).toBe(MARKER_END);
    expect(block).toContain('deploy:check: not_run');
    expect(parseBlock(block)).toEqual(blockData(result));
    const passing = await resultOf();
    expect(renderBlock(passing)).toContain('deploy:check: skipped (');
    expect(parseBlock(renderBlock(passing))).toEqual(blockData(passing));
  });

  it('splices between the markers, keeps the rest and is idempotent', async () => {
    const block = renderBlock(await resultOf());
    const body = `Intro\n\n${MARKER_START}\nold\n${MARKER_END}\n\nOutro\n`;
    const once = spliceBlock(body, block);
    expect(once).toBe(`Intro\n\n${block}\n\nOutro\n`);
    expect(spliceBlock(once, block)).toBe(once);
  });

  it('appends the block when the markers are missing', async () => {
    const block = renderBlock(await resultOf());
    const once = spliceBlock('Intro text\n', block);
    expect(once).toBe(`Intro text\n\n${block}\n`);
    expect(spliceBlock(once, block)).toBe(once);
    expect(spliceBlock('', block)).toBe(`${block}\n`);
  });
});

describe('gate:verify', () => {
  const passing = async (setup: Setup = {}): Promise<GateResult> =>
    (await run(harness(setup))).result as GateResult;

  it('accepts a fresh, passing block', async () => {
    const body = `x\n\n${renderBlock(await passing())}\n`;
    expect(verifyBody(body, SHA)).toEqual({
      ok: true,
      message: `OK: gate passed on ${SHA.slice(0, 7)}`,
    });
  });

  it('reports STALE with both short shas', async () => {
    const body = renderBlock(await passing());
    expect(verifyBody(body, OTHER)).toEqual({
      ok: false,
      message: `STALE: gate ran on ${SHA.slice(0, 7)}, PR head is ${OTHER.slice(0, 7)}`,
    });
  });

  it('reports MISSING without a block or with an empty template block', () => {
    expect(verifyBody('nothing here', SHA).message).toBe('MISSING');
    expect(verifyBody(`${MARKER_START}\n${MARKER_END}`, SHA).message).toBe('MISSING');
    expect(verifyBody(null, SHA).message).toBe('MISSING');
  });

  it('reports FAILED at the first failing step', async () => {
    const body = renderBlock(await passing({ failOn: 'cargo fmt --all --check' }));
    expect(verifyBody(body, SHA).message).toBe('FAILED at lint:rustfmt');
  });

  it('rejects a skipped step without a reason', async () => {
    const body = renderBlock(await passing()).replace(/(`deploy:check`: skipped) \(.*\)/, '$1');
    expect(verifyBody(body, SHA).message).toBe('FAILED at deploy:check');
  });

  it('reports SKIPPED TESTS with the count', async () => {
    const result = await passing();
    const tampered = {
      ...result,
      tests: {
        ...result.tests,
        unit: { passed: 1, skipped: 2, failed: 0 },
        cargo: { passed: 1, ignored: 1, failed: 0 },
      },
    };
    expect(verifyBody(renderBlock(tampered), SHA).message).toBe('SKIPPED TESTS: 3');
  });

  it('reports MALFORMED for an unreadable block', async () => {
    const good = renderBlock(await passing());
    expect(verifyBody(good.replace(/Gate `[0-9a-f]+`/, 'Gate `zz`'), SHA).message).toBe(
      'MALFORMED',
    );
    expect(verifyBody(`${MARKER_START}\ngarbage\n${MARKER_END}`, SHA).message).toBe('MALFORMED');
    expect(verifyBody(good.replace(MARKER_END, ''), SHA).message).toBe('MALFORMED');
    expect(verifyBody(good.replace(/- dirty: false\n/, ''), SHA).message).toBe('MALFORMED');
  });

  it('reads the PR through gh and sets the exit code', async () => {
    const body = renderBlock(await passing());
    const gh = (head: string) => (): RunnerResult => ({
      status: 0,
      stdout: JSON.stringify({ headRefOid: head, body }),
      stderr: '',
    });
    expect(await verifyPr('5', { runner: gh(SHA) })).toMatchObject({ exitCode: 0 });
    expect(await verifyPr('5', { runner: gh(OTHER) })).toMatchObject({ exitCode: 1 });
    expect(
      await verifyPr('5', { runner: () => ({ status: 1, stdout: '', stderr: 'nope' }) }),
    ).toMatchObject({
      exitCode: 2,
    });
  });

  it('requires a PR number', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await verifyMain([])).toBe(2);
    expect(await verifyMain(['abc'])).toBe(2);
  });
});
