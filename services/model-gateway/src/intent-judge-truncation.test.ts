import type { JudgeRequest } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import { JUDGE_SYSTEM_PROMPT, buildJudgePrompt } from './intent-judge.js';

const ID = '01HZ0000000000000000000000';
const FIELD_CAP = 4000;
const TAINT_CAP = 200;

function req(over: Partial<JudgeRequest> = {}): JudgeRequest {
  return {
    taskId: ID,
    agentId: ID,
    userId: ID,
    toolRef: 'mail.send@1',
    actionSummary: 'mail.send -> a@b.c\nargs: {}',
    destination: 'https://mail.example/send',
    justification: 'because',
    taint: [],
    taskGoal: 'summarise my inbox',
    taskGoalTrusted: true,
    originalUserRequest: '',
    agentHandle: '',
    ...over,
  } as JudgeRequest;
}

/** The marker the guard writes when it cuts the action summary (bytes). */
const GUARD_MARKER = '\n…[truncated, 12 bytes omitted]';

describe('buildJudgePrompt truncation markers (#889)', () => {
  it('marks a field cut at the cap and leaves a short one alone', () => {
    const long = 'a'.repeat(FIELD_CAP) + 'TAIL';
    const p = buildJudgePrompt(req({ actionSummary: long, justification: 'short' }));
    expect(p).not.toContain('TAIL');
    expect(p).toContain(
      'a'.repeat(FIELD_CAP) + '\n…[truncated, 4 characters omitted]\n</untrusted_data>',
    );
    expect(p).toContain('<untrusted_data name="agent_justification">\nshort\n</untrusted_data>');
    expect(p.match(/truncated/g)).toHaveLength(1);
  });

  it('does not split a surrogate pair at the cut', () => {
    const p = buildJudgePrompt(req({ actionSummary: 'a'.repeat(FIELD_CAP - 1) + '😀tail' }));
    expect(p).toContain('a'.repeat(FIELD_CAP - 1) + '\n…[truncated, 6 characters omitted]');
  });

  it('marks a cut taint entry and a cut trusted goal too', () => {
    const p = buildJudgePrompt(
      req({ taint: ['t'.repeat(TAINT_CAP + 100)], taskGoal: 'g'.repeat(FIELD_CAP + 1) }),
    );
    expect(p).toContain('…[truncated, 100 characters omitted]');
    expect(p).toContain('…[truncated, 1 characters omitted]\n</trusted_task_intent>');
  });

  it('clips the original request and agent handle at the cap with a marker', () => {
    const p = buildJudgePrompt(
      req({
        originalUserRequest: 'r'.repeat(FIELD_CAP) + 'TAIL',
        agentHandle: 'h'.repeat(FIELD_CAP + 2),
      }),
    );
    expect(p).not.toContain('TAIL');
    expect(p).toContain(
      'r'.repeat(FIELD_CAP) + '\n…[truncated, 4 characters omitted]\n</untrusted_data>',
    );
    expect(p).toContain(
      'h'.repeat(FIELD_CAP) + '\n…[truncated, 2 characters omitted]\n</untrusted_data>',
    );
  });

  it("keeps the guard's own marker in the summary", () => {
    const p = buildJudgePrompt(
      req({ actionSummary: 'mail.send -> x\nargs: {"a":"b"' + GUARD_MARKER }),
    );
    expect(p).toContain('{"a":"b"' + GUARD_MARKER + '\n</untrusted_data>');
  });

  it('tells the judge that a truncated block means ask, never allow', () => {
    expect(JUDGE_SYSTEM_PROMPT).toContain('"…[truncated, N bytes omitted]"');
    expect(JUDGE_SYSTEM_PROMPT).toContain('answer "ask", never "allow"');
  });
});
