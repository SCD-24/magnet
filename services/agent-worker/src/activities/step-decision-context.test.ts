import { describe, expect, it } from 'vitest';
import type { AgentTool, GateMode, RunAgentStepInput } from '@magnet/runtime-contracts';
import type { GenerateResult } from './index.js';
import { roundProvenance, storedTaint } from './taint.js';
import { allow, base, harness, textRes, tool } from './step-harness.js';

const recorder: AgentTool = {
  ...tool,
  modelName: 'decision__record',
  toolRef: 'decision@1:record',
  toolId: 'decision',
  action: 'record',
  destination: 'internal:decision',
  credentialHandle: '',
  risk: 'write-reversible',
};

const MODES: GateMode[] = ['off', 'shadow', 'enforce'];
const TAINT_PARAM = 5;
const RECORD_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB1';

const record = (taint: string[]) => ({
  id: RECORD_ID,
  text: 'use Postgres',
  createdAt: '2026-01-01T00:00:00Z',
  taint,
});
const withRecords = (taints: string[][]): RunAgentStepInput => ({
  ...base,
  tools: [recorder],
  taintComplete: true,
  context: { ...base.context, decisions: taints.map(record) },
});

const recordCall: GenerateResult = {
  ...textRes(''),
  stopReason: 'tool_use',
  blocks: [
    {
      block: {
        case: 'toolUse',
        value: { id: 'd1', name: 'decision__record', inputJson: '{"text":"next"}' },
      },
    },
  ],
};

async function run(mode: GateMode, step: RunAgentStepInput) {
  const h = harness([recordCall, textRes('done')], [allow('ok')], undefined, {
    gateMode: () => Promise.resolve(mode),
  });
  await h.acts.runAgentStep(step);
  const insert = h.queries.find((q) => q.sql.includes('INSERT INTO runtime.decision_record'));
  return { stored: insert?.params[TAINT_PARAM], proposed: h.proposed[0]?.taint };
}

describe('decision records in the context, by gate mode', () => {
  it.each(MODES)('a web record stores web on the next decision (%s)', async (mode) => {
    expect((await run(mode, withRecords([['web']]))).stored).toEqual(['web']);
  });

  it.each(MODES)('a clean record stores no label and taints no round (%s)', async (mode) => {
    const out = await run(mode, withRecords([[]]));
    expect(out.stored).toEqual([]);
    expect(out.proposed).toEqual([]);
  });

  it.each(MODES)('one web record among clean ones stores web (%s)', async (mode) => {
    expect((await run(mode, withRecords([[], ['web'], []]))).stored).toEqual(['web']);
  });

  it.each([
    ['off', []],
    ['shadow', []],
    ['enforce', ['web']],
  ] as const)('the Guard sees a web record only in enforce, here %s', async (mode, taint) => {
    expect((await run(mode, withRecords([['web']]))).proposed).toEqual(taint);
  });

  it('keeps every label of a record, not only web', async () => {
    const scope = { tools: [recorder], gateEnforced: () => Promise.resolve(true) };
    const { context } = withRecords([['web', 'mcp']]);
    expect((await roundProvenance([], scope, { context })).taint).toEqual(['web', 'mcp']);
    expect(storedTaint([], scope, { context })).toEqual(['web', 'mcp']);
  });

  it('adds a record label to the round only when the gate enforces', async () => {
    const { context } = withRecords([['web']]);
    const taints = await Promise.all(
      [false, true].map(
        async (on) =>
          (
            await roundProvenance(
              [],
              { tools: [], gateEnforced: () => Promise.resolve(on) },
              { context },
            )
          ).taint,
      ),
    );
    expect(taints).toEqual([[], ['web']]);
  });

  it('reads a record stored under shadow as web once the gate enforces', async () => {
    const shadowRow = withRecords([['web']]);
    const stored = (await run('shadow', shadowRow)).stored;
    const reread = withRecords([stored as string[]]);
    expect((await run('enforce', reread)).proposed).toEqual(['web']);
  });
});
