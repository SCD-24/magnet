import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  MARKER_END,
  MARKER_START,
  blockData,
  parseBlock,
  renderBlock,
  spliceBlock,
  type GateResult,
  type Runner,
  type RunnerResult,
} from '../scripts/gate.mjs';
import {
  main as verifyMain,
  verifyAgentLine,
  verifyBody,
  verifyMergeReadiness,
  verifyPr,
  type PrReadinessView,
} from '../scripts/gate-verify.mjs';
import { OTHER, SHA, harness, run, type Setup } from './gate-harness.js';

const at = (second: number): string => `2026-12-26T10:00:0${second}Z`;
const comment = (body: string, second: number, authorAssociation = 'OWNER') => ({
  body,
  createdAt: at(second),
  authorAssociation,
});
const review = (body: string, second: number, state = 'COMMENTED') => ({
  body,
  submittedAt: at(second),
  authorAssociation: 'OWNER',
  state,
});
const HOLD_BUG = comment('HOLD: bug', 1);
const expectHeld = (view: PrReadinessView, held: boolean): void => {
  expect(verifyMergeReadiness(view)).toEqual(
    held
      ? { ok: false, message: 'HOLD: active hold comment on PR' }
      : { ok: true, message: 'merge ready' },
  );
};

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
    const body = 'Agent: dev-agent\n\n' + renderBlock(await passing());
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

  describe('Agent: line (#885)', () => {
    const ghBody = (body: string) => (): RunnerResult => ({
      status: 0,
      stdout: JSON.stringify({ headRefOid: SHA, body }),
      stderr: '',
    });
    const message = (line: string): string => verifyAgentLine(line + '\n\n').message;

    it.each([
      'Agent: dev-agent',
      'Agent: dev-agent-2',
      'Agent: @dev-agent',
      'Agent: human',
      'Agent:human',
      'agent: coordinator-agent',
      'Agent: outside Magnet: Claude Code',
      'Summary\n\nRefs #885\n\nAgent: dev-agent\n\nOther text',
    ])('accepts %j', (line) => {
      expect(verifyAgentLine(line + '\n')).toEqual({ ok: true, message: 'agent line ok' });
    });

    it('reports AGENT LINE MISSING when the body has no Agent: line', () => {
      expect(message('')).toBe('AGENT LINE MISSING');
      expect(message('Some text about the Agent: tool')).toBe('AGENT LINE MISSING');
      expect(verifyAgentLine(null).message).toBe('AGENT LINE MISSING');
    });

    it.each([
      'Agent: <handle or "human">',
      'Agent:',
      'Agent:   ',
      'Agent: two words',
      'Agent: outside Magnet:',
      'Agent: outside Magnet',
      'Agent: -x',
    ])('reports AGENT LINE INVALID for %j', (line) => {
      expect(message(line)).toBe('AGENT LINE INVALID');
    });

    it('ignores an Agent: line inside an HTML comment, like the template placeholder', () => {
      const comment = '<!-- Agent: dev-agent -->\n\n';
      expect(message(comment)).toBe('AGENT LINE MISSING');
      expect(verifyAgentLine(comment + 'Agent: dev-agent\n').ok).toBe(true);
    });

    it('fails the unfilled PR template line', () => {
      const template = readFileSync(
        fileURLToPath(new URL('../.github/pull_request_template.md', import.meta.url)),
        'utf8',
      );
      expect(template).toMatch(/^Agent: <handle or "human">$/m);
      expect(verifyAgentLine(template).message).toBe('AGENT LINE INVALID');
      expect(template).toMatch(/^Task: /m);
    });

    it('ignores a Task: line: it neither satisfies nor breaks the Agent: check (#885)', () => {
      expect(verifyAgentLine('Agent: dev-agent\nTask: run 01ABC\n').ok).toBe(true);
      expect(verifyAgentLine('Task: run 01ABC\n').message).toBe('AGENT LINE MISSING');
    });

    it('makes verifyPr exit 1 for a good gate block without a valid Agent: line', async () => {
      const block = renderBlock(await passing());
      expect(await verifyPr('5', { runner: ghBody('Agent: dev-agent\n\n' + block) })).toEqual({
        exitCode: 0,
        message: 'OK: gate passed on ' + SHA.slice(0, 7),
      });
      expect(await verifyPr('5', { runner: ghBody(block) })).toEqual({
        exitCode: 1,
        message: 'AGENT LINE MISSING',
      });
      expect(
        await verifyPr('5', { runner: ghBody('Agent: <handle or "human">\n' + block) }),
      ).toEqual({
        exitCode: 1,
        message: 'AGENT LINE INVALID',
      });
    });

    it('reports the gate failure first when both the block and the line are bad', async () => {
      const stale = renderBlock(await passing());
      const runner = (): RunnerResult => ({
        status: 0,
        stdout: JSON.stringify({ headRefOid: OTHER, body: stale }),
        stderr: '',
      });
      expect((await verifyPr('5', { runner })).message).toMatch(/^STALE/);
    });
  });

  it('requires a PR number', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await verifyMain([])).toBe(2);
    expect(await verifyMain(['abc'])).toBe(2);
    expect(await verifyMain(['5', '--head'])).toBe(2);
    expect(await verifyMain(['5', '--head', 'not-a-sha'])).toBe(2);
  });

  describe('merge readiness checks', () => {
    it('rejects draft, change requests, hold labels, hold comments, and moved heads', () => {
      expect(verifyMergeReadiness({ headRefOid: SHA, isDraft: true }).message).toBe(
        'DRAFT: PR is still a draft',
      );
      expect(
        verifyMergeReadiness({ headRefOid: SHA, reviewDecision: 'CHANGES_REQUESTED' }).message,
      ).toBe('CHANGES REQUESTED: unresolved change request on PR');
      expect(
        verifyMergeReadiness({ headRefOid: SHA, labels: [{ name: 'do-not-merge' }] }).message,
      ).toBe('HOLD: label do-not-merge');
      expect(
        verifyMergeReadiness({
          headRefOid: SHA,
          comments: [{ body: 'HOLD: wait for follow-up fix' }],
        }).message,
      ).toBe('HOLD: active hold comment on PR');
      expect(
        verifyMergeReadiness({
          headRefOid: SHA,
          comments: [comment('HOLD: wait for fix', 1), comment('UNHOLD\n\nfix is in', 2)],
        }).ok,
      ).toBe(true);
      expect(verifyMergeReadiness({ headRefOid: OTHER }, SHA).message).toBe(
        `HEAD MOVED: expected ${SHA.slice(0, 7)}, PR head is ${OTHER.slice(0, 7)}`,
      );
      expect(verifyMergeReadiness({ headRefOid: SHA }, SHA).ok).toBe(true);
      expect(verifyMergeReadiness({ headRefOid: SHA }, SHA.toUpperCase()).ok).toBe(true);
      expect(verifyMergeReadiness({ headRefOid: SHA }, SHA.slice(0, 12)).ok).toBe(false);
    });

    it.each<[number, string, boolean]>([
      [1, 'HOLD: bug', true],
      [2, 'HOLD: bug\nUNHOLD only after the fix is reviewed', true],
      [3, '**HOLD:** bug', true],
      [4, '@dev-mag HOLD: bug', true],
      [5, '@dev-mag, @infosec-mag **HOLD:** bug', true],
      [6, '- HOLD: bug', true],
      [7, '## HOLD', true],
      [8, '🛑 HOLD: bug', true],
      [9, 'HOLD until infosec approves', true],
      [10, 'Review done.\r\n\r\nHOLD: bug\r\n', true],
      [11, '**DO NOT MERGE**', true],
      [12, 'Do not merge at efd07450', true],
      [13, 'HOLD on merging until CI is green', true],
      [14, 'Hold on, nice work', false],
      [15, 'Hold on', false],
      [16, 'Holding off on this', false],
      [17, '> HOLD: bug', false],
      [18, '`HOLD:` is the marker', false],
      [19, '~~HOLD: bug~~', false],
      [20, 'Please hold: bug', false],
      [21, 'UNHOLD', false],
      [53, 'DO-NOT-MERGE: blocker', true],
      [54, 'DO_NOT_MERGE', true],
      [55, "Don't merge: blocker", true],
      [56, 'Don’t merge yet', true],
      [57, '**On hold** until infosec review lands', true],
      [58, 'On-hold: blocker', true],
      [59, 'No longer on hold', false],
      [60, 'Blocker found.\nDO NOT MERGE.', true],
      [61, 'Blocker found. DO NOT MERGE.', false],
      [64, ':warning: HOLD: bug', true],
      [65, ':no_entry: DO NOT MERGE', true],
      [66, '- [x] HOLD: bug', true],
      [67, 'infosec-mag: HOLD: bug', true],
      [68, '[infosec-mag] HOLD: bug', true],
      [69, '**Verdict:** HOLD', true],
      [70, ':warning: [infosec-mag] Verdict: DO-NOT-MERGE: bug', true],
      [71, 'Review done.\rHOLD: bug', true],
      [72, 'Review done.\u2028HOLD: bug', true],
      [73, 'Review done.\u2029HOLD: bug', true],
      [74, 'Status: hold cleared', false],
      [75, 'Note: hold on, nice work', false],
      [76, 'Quote: > HOLD: bug', false],
      [77, 'Marker: `HOLD:`', false],
      [78, 'Verdict for this PR: HOLD', false],
      [79, 'infosec-mag HOLD: bug', false],
    ])('case %i: a single comment %j has held = %s', (_case, body, held) => {
      expectHeld({ comments: [comment(body, 1)] }, held);
    });

    it.each<[number, string, boolean]>([
      [22, 'UNHOLD', false],
      [23, '**UNHOLD**', false],
      [24, '@dev-mag UNHOLD\n\nFixed at abc1234', false],
      [25, 'Hold cleared', false],
      [26, 'CLEAR HOLD', false],
      [27, 'Hold cleared? No, still broken', true],
      [28, 'UNHOLD only after the fix is reviewed', true],
      [29, 'UNHOLD — fix is in', true],
      [30, 'UNHOLD: fixed', true],
      [31, 'UNHOLD the old one\nHOLD: new blocker', true],
      [32, 'To clear it, post:\n\nUNHOLD', true],
      [33, '```\nUNHOLD\n```', true],
      [34, '<!--\nUNHOLD\n-->', true],
      [35, 'looks good <!--\nUNHOLD\n-->', true],
      [36, '> UNHOLD', true],
      [62, 'UNHOLD\n\nWas on hold for F1', false],
      [63, "UNHOLD\nDon't merge until CI is green", true],
      [80, ':white_check_mark: UNHOLD', true],
      [81, 'Verdict: UNHOLD', true],
      [82, '- [x] UNHOLD', true],
      [83, 'UNHOLD\n\nFixed: see abc1234', false],
      [84, 'UNHOLD\n\nReason: hold was for F1', true],
      [85, 'UNHOLD\r\rFixed at abc1234', false],
      [86, 'UNHOLD\rHOLD: still broken', true],
      [87, 'UNHOLD\u2028HOLD: still broken', true],
    ])('case %i: after a hold, the comment %j has held = %s', (_case, body, held) => {
      expectHeld({ comments: [HOLD_BUG, comment(body, 2)] }, held);
    });

    it.each<[number, string, PrReadinessView, boolean]>([
      [37, 'clear by NONE', { comments: [HOLD_BUG, comment('UNHOLD', 2, 'NONE')] }, true],
      [
        38,
        'clear by CONTRIBUTOR',
        { comments: [HOLD_BUG, comment('UNHOLD', 2, 'CONTRIBUTOR')] },
        true,
      ],
      [
        39,
        'clear without an association',
        { comments: [HOLD_BUG, { body: 'UNHOLD', createdAt: at(2) }] },
        true,
      ],
      [
        40,
        'clear by COLLABORATOR',
        { comments: [HOLD_BUG, comment('UNHOLD', 2, 'COLLABORATOR')] },
        false,
      ],
      [41, 'hold by NONE', { comments: [comment('HOLD: x', 1, 'NONE')] }, true],
      [42, 'hold in a review only', { reviews: [review('HOLD: x', 1)] }, true],
      [
        43,
        'review hold after a comment clear',
        { comments: [comment('UNHOLD', 1)], reviews: [review('HOLD: x', 2)] },
        true,
      ],
      [
        44,
        'comment clear after a review hold',
        { comments: [comment('UNHOLD', 2)], reviews: [review('HOLD: x', 1)] },
        false,
      ],
      [
        45,
        'clear in an approving review',
        { comments: [HOLD_BUG], reviews: [review('UNHOLD', 2, 'APPROVED')] },
        false,
      ],
      [
        46,
        'approving review without a clear',
        { comments: [HOLD_BUG], reviews: [review('LGTM', 2, 'APPROVED')] },
        true,
      ],
      [
        47,
        'clear in the same second as the hold',
        { comments: [HOLD_BUG, comment('UNHOLD', 1)] },
        true,
      ],
      [
        48,
        'new hold after a clear',
        { comments: [HOLD_BUG, comment('UNHOLD', 2), comment('HOLD: again', 3)] },
        true,
      ],
      [
        49,
        'later clear listed before the hold',
        { comments: [comment('UNHOLD', 2), HOLD_BUG] },
        false,
      ],
      [
        50,
        'hold without a time',
        { comments: [{ body: 'HOLD: x', authorAssociation: 'OWNER' }, comment('UNHOLD', 2)] },
        true,
      ],
      [
        51,
        'clear without a time',
        { comments: [HOLD_BUG, { body: 'UNHOLD', authorAssociation: 'OWNER' }] },
        true,
      ],
      [52, 'empty view', {}, false],
    ])('case %i: %s', (_case, _name, view, held) => {
      expectHeld(view, held);
    });

    it('requests reviews from gh and blocks verifyPr on a hold in a review body', async () => {
      const body = 'Agent: dev-agent\n\n' + renderBlock(await passing());
      const runner = vi.fn<Runner>(() => ({
        status: 0,
        stdout: JSON.stringify({
          headRefOid: SHA,
          body,
          comments: [],
          reviews: [review('HOLD: bug', 1)],
        }),
        stderr: '',
      }));
      expect(await verifyPr('5', { runner })).toEqual({
        exitCode: 1,
        message: 'HOLD: active hold comment on PR',
      });
      const args = runner.mock.calls[0]?.[1] ?? [];
      expect(args[args.indexOf('--json') + 1]?.split(',')).toContain('reviews');
    });

    it('blocks verifyPr and verifyMain --head when PR has an active hold or moved head', async () => {
      const block = 'Agent: dev-agent\n\n' + renderBlock(await passing());
      const heldRunner = (): RunnerResult => ({
        status: 0,
        stdout: JSON.stringify({
          headRefOid: SHA,
          body: block,
          isDraft: false,
          reviewDecision: 'APPROVED',
          labels: [],
          comments: [{ body: 'HOLD: teammate still pushing a fix' }],
        }),
        stderr: '',
      });
      expect(await verifyPr('5', { runner: heldRunner })).toEqual({
        exitCode: 1,
        message: 'HOLD: active hold comment on PR',
      });

      const okRunner = (): RunnerResult => ({
        status: 0,
        stdout: JSON.stringify({
          headRefOid: SHA,
          body: block,
          isDraft: false,
          reviewDecision: 'APPROVED',
          labels: [],
          comments: [],
        }),
        stderr: '',
      });
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(await verifyMain(['5', '--head', SHA], { runner: okRunner })).toBe(0);
      expect(await verifyMain(['5', '--head', SHA.toUpperCase()], { runner: okRunner })).toBe(0);
      expect(await verifyMain(['5', '--head', OTHER], { runner: okRunner })).toBe(1);
      expect(await verifyMain(['5', '--head', SHA.slice(0, 7)], { runner: okRunner })).toBe(2);
    });
  });
});
