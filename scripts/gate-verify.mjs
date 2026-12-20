#!/usr/bin/env node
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

const AGENT_LINE = /^Agent:[ \t]*(.*?)[ \t]*$/im;
const AGENT_VALUE = /^(?:@?[A-Za-z0-9][A-Za-z0-9_.-]*|outside Magnet: \S.*)$/;

export function verifyAgentLine(body) {
  const match = AGENT_LINE.exec((body ?? '').replace(/<!--[\s\S]*?-->/g, ''));
  if (!match) return { ok: false, message: 'AGENT LINE MISSING' };
  if (!AGENT_VALUE.test(match[1])) return { ok: false, message: 'AGENT LINE INVALID' };
  return { ok: true, message: 'agent line ok' };
}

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
  let verdict = verifyBody(view.body, view.headRefOid);
  if (verdict.ok) {
    const agent = verifyAgentLine(view.body);
    if (!agent.ok) verdict = agent;
  }
  return { exitCode: verdict.ok ? 0 : FAIL_EXIT, message: verdict.message };
}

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
