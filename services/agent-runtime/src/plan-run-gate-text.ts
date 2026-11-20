import { PLAN_RUN_UNTRUSTED_TAINT } from '@magnet/runtime-contracts';
import type { RunPlanRunResult } from '@magnet/runtime-contracts';
import { frameAgentMessage } from './agent-message-frame.js';
import { cleanEntry } from './plan-run-gate-facts.js';
import type { GateAnswer, GateClause, GateFinish } from './plan-run-store.js';

const SHORT_COMMIT = 12;
const ACK_PATHS = 10;

/** The text of a gate run whose plan was no longer open. */
export const GATE_NOT_OPEN_TEXT = 'the plan is no longer open; nothing was computed';

const STATES: ReadonlyMap<string, string> = new Map([
  ['passed', 'passed'],
  ['needs_ack', "needs the user's acknowledgement"],
]);

const MODES: ReadonlyMap<string, string> = new Map([
  [
    'pr',
    'push the plan branch, then open the pull request with the connector; then call plan ship with result {pr_url}\n' +
      'the base branch on the code host must still be the commit the gate compared with; if it moved, fetch it, reopen the plan and ship again',
  ],
  ['push-only', 'push the plan branch, then call plan ship with result {pushed_sha}'],
  ['local', 'call plan ship with result {}'],
]);

const NOT_REQUIRED = 'the gate is not required for this agent; the plan is ready to ship';
const ACK_TAIL = 'The user must acknowledge this on the Plans tab; tell them and wait';

/**
 * What the lead does with a plan made ready to ship: the sentence of its ship mode, then whether
 * it may force-push.
 * @param mode - the ship mode the store chose.
 * @param forceWithLease - whether the user allowed --force-with-lease for this agent.
 * @returns the lines, joined.
 */
export function readyText(mode: string | null, forceWithLease: boolean): string {
  const how = mode === null ? undefined : MODES.get(mode);
  const push = forceWithLease
    ? 'you may use --force-with-lease on this branch'
    : 'never force-push';
  return how === undefined ? push : `${how}\n${push}`;
}

const text = (value: unknown) => (typeof value === 'string' ? cleanEntry(value) : '');

function clauseLine(c: GateClause): string {
  return `${text(c.id)}: ${c.ok === true ? 'ok' : 'NOT ok'} - ${text(c.detail)}`;
}

function ackText(files: unknown): string {
  const paths = (Array.isArray(files) ? files : []).slice(0, ACK_PATHS).map(text);
  if (paths.length === 0)
    return `the check_files clause needs the user's acknowledgement. ${ACK_TAIL}`;
  return `the change touches files that define the checks: ${paths.join(', ')}. ${ACK_TAIL}`;
}

function nextLines(a: GateAnswer): string[] {
  if (a.ready === true) {
    const open = a.required !== true && a.gate.state !== 'passed' ? [NOT_REQUIRED] : [];
    return [...open, readyText(a.mode, a.force_with_lease === true)];
  }
  return a.gate.state === 'needs_ack' ? [ackText(a.gate.check_files)] : [];
}

/**
 * The result of a gate run, built only from the store's answer: the gate's state on its commit,
 * one line per clause and what the lead does next, framed as untrusted (file paths are repository
 * data). A refusal of a plan no longer open is a plain failure.
 * @param agentId - the agent the run belongs to.
 * @param answer - the answer of runtime.plan_gate_finish, or the stored gate.
 * @returns the tool result.
 */
export function gateText(agentId: string, answer: GateFinish): RunPlanRunResult {
  if ('refused' in answer) return { content: GATE_NOT_OPEN_TEXT, taint: [], isError: true };
  const { gate } = answer;
  const commit = text(gate.commit).slice(0, SHORT_COMMIT);
  const lines = [
    `ship gate on ${commit}: ${STATES.get(gate.state) ?? 'not passed'}`,
    ...(Array.isArray(gate.clauses) ? gate.clauses : []).map(clauseLine),
    ...nextLines(answer),
  ];
  const content = frameAgentMessage({
    ...{ senderAgentId: agentId, senderHandle: 'gate', hop: 0, text: lines.join('\n') },
  });
  return { content, taint: [PLAN_RUN_UNTRUSTED_TAINT] };
}
