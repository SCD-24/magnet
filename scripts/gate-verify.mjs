#!/usr/bin/env node
/**
 * Verify the gate block of a pull request: `pnpm gate:verify <n>`.
 * Exits 0 only when the PR body carries a parsable gate block whose SHA equals the PR head, every
 * step passed (or was skipped with a reason) and no test was skipped, ignored or failed.
 * The block is a self-attestation, not proof (see docs/conventions/merge-gate.md).
 */
import console from 'node:console';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { parseBlock } from './gate-block.mjs';
import { execRunner } from './gate.mjs';

const SHORT_SHA = 7;
const ARGS_OFFSET = 2;
const FAIL_EXIT = 1;
const USAGE_EXIT = 2;

/**
 * Count the tests that were skipped, ignored or failed.
 * @param {{unit: object, integration: object, cargo: object}} tests - counts from the block.
 * @returns {number} how many tests did not pass.
 */
function notPassedCount(tests) {
  const { unit, integration, cargo } = tests;
  return (
    unit.skipped +
    unit.failed +
    integration.skipped +
    integration.failed +
    cargo.ignored +
    cargo.failed
  );
}

/**
 * Judge a PR body against the PR head.
 * @param {string} body - PR body.
 * @param {string} head - full head sha of the PR.
 * @returns {{ok: boolean, message: string}} verdict with the line to print.
 */
export function verifyBody(body, head) {
  let data;
  try {
    data = parseBlock(body ?? '');
  } catch {
    return { ok: false, message: 'MALFORMED' };
  }
  if (!data) return { ok: false, message: 'MISSING' };
  if (data.sha !== head) {
    return {
      ok: false,
      message: `STALE: gate ran on ${data.sha.slice(0, SHORT_SHA)}, PR head is ${head.slice(0, SHORT_SHA)}`,
    };
  }
  if (data.dirty) return { ok: false, message: 'FAILED at dirty-worktree' };
  const bad = data.steps.find(
    (s) => !(s.status === 'passed' || (s.status === 'skipped' && s.reason)),
  );
  if (bad) return { ok: false, message: `FAILED at ${bad.name}` };
  if (data.verdict !== 'PASS') return { ok: false, message: 'MALFORMED' };
  const count = notPassedCount(data.tests);
  if (count > 0) return { ok: false, message: `SKIPPED TESTS: ${count}` };
  return { ok: true, message: `OK: gate passed on ${head.slice(0, SHORT_SHA)}` };
}

/**
 * Verify one PR through gh.
 * @param {string} pr - PR number.
 * @param {{runner?: Function, root?: string}} [deps] - injectable runner and working directory.
 * @returns {Promise<{exitCode: number, message: string}>} exit code and the line to print.
 */
export async function verifyPr(pr, deps = {}) {
  const runner = deps.runner ?? execRunner;
  const res = await runner('gh', ['pr', 'view', pr, '--json', 'headRefOid,body'], {
    cwd: deps.root,
  });
  if (res.status !== 0) {
    return {
      exitCode: USAGE_EXIT,
      message: `gate:verify: gh pr view ${pr} failed: ${String(res.stderr ?? '').trim()}`,
    };
  }
  let view;
  try {
    view = JSON.parse(res.stdout);
  } catch {
    return { exitCode: USAGE_EXIT, message: `gate:verify: unreadable gh output for PR ${pr}` };
  }
  const verdict = verifyBody(view.body, view.headRefOid);
  return { exitCode: verdict.ok ? 0 : FAIL_EXIT, message: verdict.message };
}

/**
 * CLI entry.
 * @param {string[]} argv - arguments after the script name.
 * @param {{runner?: Function, root?: string}} [deps] - injectable dependencies.
 * @returns {Promise<number>} process exit code.
 */
export async function main(argv, deps = {}) {
  const pr = argv.filter((a) => a !== '--')[0];
  if (!pr || !/^\d+$/.test(pr)) {
    console.error('usage: pnpm gate:verify <pr-number>');
    return USAGE_EXIT;
  }
  const { exitCode, message } = await verifyPr(pr, deps);
  (exitCode === 0 ? console.log : console.error)(message);
  return exitCode;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  main(process.argv.slice(ARGS_OFFSET), { root }).then((code) => process.exit(code));
}
