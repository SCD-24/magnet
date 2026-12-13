import { readFileSync } from 'node:fs';
import { create } from '@bufbuild/protobuf';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import { settle } from './worker-outcome.js';

/**
 * Every refusal reason of the Guard's routine-grant stage, read from its source so a reason added
 * there without a hint here fails this test.
 */
const GRANT_REASONS = [
  ...readFileSync(
    new URL('../../../policy-guard/src/eval/routine_grant.rs', import.meta.url),
    'utf8',
  ).matchAll(/pub const REASON_\w+: &str = "(grant_\w+)";/g),
].map((m) => m[1] as string);

const CALL = { toolUseId: 'tu_1', modelName: 'computer__exec', input: {} };

/** The tool result text `settle` gives the model for an outcome. */
function settled(outcome: Outcome, reason: string, resumed = false): string | undefined {
  const s = settle(CALL, 'req', create(ActionOutcomeSchema, { outcome, reason }), resumed);
  if (!('result' in s)) throw new Error('expected a result');
  expect(s.result.isError).toBe(true);
  return s.result.content;
}

describe('settle', () => {
  it.each([
    [
      'unattended_high_risk',
      'no user is present, so this action cannot run in this task; do not retry, report it instead; if work the user asked for is stalled and you cannot fix it now, tell the user in the room, naming them, what is blocked and what to allow',
    ],
    [
      'unattended_ask_user',
      'no user is present to answer, so you cannot ask a question in this task; do not retry: make the safest choice yourself and say which one in your reply, or report what is blocked',
    ],
    [
      'unattended_secret_ask',
      'this secret asks the user each time and no user is present to approve, so it cannot be used in this task; do not retry or look for another way to use it: report what needed the secret, so the user can run it themselves or change the secret',
    ],
    [
      'unattended_destination_not_allowed',
      'no user is present and this host was never allowed; do not retry, report the host; if work the user asked for is stalled and you cannot fix it now, tell the user in the room, naming them, what is blocked and what to allow',
    ],
    [
      'unattended_login_read',
      'no user is present, so the signed-in browser profile cannot be used in this task, by read_page use_login or by a command that touches the profile; do not retry: read the page without it, or report what needs a login',
    ],
    [
      'unattended_desktop_input',
      'no user is present, so the desktop cannot be driven in this task (no mouse or keyboard input, and no exec of xdotool or a browser debugging port); do not retry and do not work around it: report what needs doing on the screen',
    ],
    [
      'skill_proposal_needs_attended_task',
      'skills can only be proposed in a task the user gave you directly; continue without it',
    ],
    [
      'desktop_held_by_other_sub_agent',
      'another sub-agent is using the mouse and keyboard; wait for it or use exec',
    ],
  ])('appends the hint for the Guard refusal %s', (reason, hint) => {
    expect(settled(Outcome.BLOCK, reason)).toBe(
      `action not permitted (BLOCK): ${reason} (${hint})`,
    );
  });

  it.each([
    'pr_needs_user',
    'gate_no_plan',
    'gate_not_passed',
    'gate_head_mismatch',
    'gate_base_stale',
    'pr_approval_stale',
    'gate_base_mismatch',
    'gate_probe_failed',
    'work_item_ref_mismatch',
    'pr_args_unreadable',
    'pr_expected_head_mismatch',
    'run_job_minutes_over_setting',
    'account_erasure_pending',
    ...GRANT_REASONS,
  ])('gives the Guard refusal %s a hint that names no product', (reason) => {
    const text = settled(Outcome.BLOCK, reason) ?? '';
    expect(text).toMatch(new RegExp(`^action not permitted \\(BLOCK\\): ${reason} \\(.+\\)$`));
    expect(text).not.toMatch(/github|gitlab|bitbucket|jenkins/i);
  });

  it('reads all ten routine-grant reasons from the Guard', () => {
    expect([...GRANT_REASONS].sort()).toEqual([
      'grant_action_not_covered',
      'grant_command_not_granted',
      'grant_expired',
      'grant_limit_exceeded',
      'grant_missing',
      'grant_not_yet_valid',
      'grant_origin_unresolved',
      'grant_revoked',
      'grant_spec_changed',
      'grant_unreadable',
    ]);
  });

  it('tells the model to send the pull request number as a JSON integer when a merge names it unreadably', () => {
    expect(settled(Outcome.BLOCK, 'pr_args_unreadable')).toContain(
      'send the pull request number as a JSON integer',
    );
  });

  it('tells the model to ask for fewer minutes when the job cap of the user is exceeded', () => {
    expect(settled(Outcome.BLOCK, 'run_job_minutes_over_setting')).toContain(
      'ask for fewer minutes, or split the work',
    );
  });

  it('adds no hint to a reason without one', () => {
    expect(settled(Outcome.DENY, 'policy')).toBe('action not permitted (DENY): policy');
  });

  it('tells the model nothing ran and not to repeat a call whose approval timed out', () => {
    expect(settled(Outcome.ASK, '', true)).toBe(
      'approval not granted in time; nothing ran. Do not repeat the call: tell the user what is waiting and continue with what you can do.',
    );
  });
});
