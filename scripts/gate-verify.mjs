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
const HOLD_LABEL = /^(?:hold|do[- ]?not[- ]?merge|wip)$/i;
const MARKER_PREFIX = /^(?:[^\p{L}@>`~<]|@[\w-]+)*/u;
const HOLD_LINE =
  /^(?:(?:on[- \t]+)?hold\b(?![ \t]+cleared\b|[ \t]+on[ \t]*(?:[,.!]|$))|do(?:[- \t]*not|n['’]?t)[- \t]*merge\b)/i;
const CLEAR_LINE = /^(?:unhold|hold[ \t]+cleared|clear[ \t]+hold)$/i;
const CLEAR_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/;
const LINE_LABEL = /^\p{L}[\w-]*[\]:]/u;
const HEX_SHA = /^[0-9a-f]{40}$/i;

export function verifyAgentLine(body) {
  const match = AGENT_LINE.exec((body ?? '').replace(/<!--[\s\S]*?-->/g, ''));
  if (!match) return { ok: false, message: 'AGENT LINE MISSING' };
  if (!AGENT_VALUE.test(match[1])) return { ok: false, message: 'AGENT LINE INVALID' };
  return { ok: true, message: 'agent line ok' };
}

function markerLines(body) {
  if (typeof body !== 'string') return [];
  return body
    .split(LINE_BREAK)
    .filter((line) => line.trim() !== '')
    .map((line) => line.replace(/[*_]/g, '').replace(MARKER_PREFIX, '').trim());
}

function isHoldLine(line) {
  let rest = line;
  while (!HOLD_LINE.test(rest)) {
    if (!LINE_LABEL.test(rest)) return false;
    rest = rest.replace(LINE_LABEL, '').replace(MARKER_PREFIX, '');
  }
  return true;
}

function hasActiveHold(view) {
  const entries = [
    ...(view?.comments ?? []).map((entry) => ({ entry, time: Date.parse(entry?.createdAt) })),
    ...(view?.reviews ?? []).map((entry) => ({ entry, time: Date.parse(entry?.submittedAt) })),
  ];
  let latestHold = -Infinity;
  let latestClear = -Infinity;
  for (const { entry, time } of entries) {
    const lines = markerLines(entry?.body);
    if (lines.some(isHoldLine)) {
      latestHold = Math.max(latestHold, Number.isNaN(time) ? Infinity : time);
    } else if (
      CLEAR_LINE.test(lines[0] ?? '') &&
      CLEAR_ASSOCIATIONS.has(entry?.authorAssociation) &&
      !Number.isNaN(time)
    ) {
      latestClear = Math.max(latestClear, time);
    }
  }
  return latestHold !== -Infinity && latestHold >= latestClear;
}

export function verifyMergeReadiness(view, expectedHead) {
  if (expectedHead !== undefined) {
    const head = String(view?.headRefOid ?? '');
    if (head.toLowerCase() !== expectedHead.toLowerCase()) {
      return {
        ok: false,
        message: `HEAD MOVED: expected ${expectedHead.slice(0, SHORT_SHA)}, PR head is ${head.slice(0, SHORT_SHA)}`,
      };
    }
  }
  if (view?.isDraft === true) {
    return { ok: false, message: 'DRAFT: PR is still a draft' };
  }
  if (view?.reviewDecision === 'CHANGES_REQUESTED') {
    return { ok: false, message: 'CHANGES REQUESTED: unresolved change request on PR' };
  }
  const holdLabel = (view?.labels ?? []).find((l) => HOLD_LABEL.test(String(l?.name ?? '')));
  if (holdLabel) {
    return { ok: false, message: `HOLD: label ${holdLabel.name}` };
  }
  if (hasActiveHold(view)) {
    return { ok: false, message: 'HOLD: active hold comment on PR' };
  }
  return { ok: true, message: 'merge ready' };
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
  const res = await runner(
    'gh',
    ['pr', 'view', pr, '--json', 'headRefOid,body,isDraft,reviewDecision,labels,comments,reviews'],
    { cwd: deps.root },
  );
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
  if (verdict.ok) {
    const ready = verifyMergeReadiness(view, deps.expectedHead);
    if (!ready.ok) verdict = ready;
  }
  return { exitCode: verdict.ok ? 0 : FAIL_EXIT, message: verdict.message };
}

function parseVerifyArgs(argv) {
  const cleaned = argv.filter((a) => a !== '--');
  let pr;
  let expectedHead;
  for (let i = 0; i < cleaned.length; i += 1) {
    const arg = cleaned[i];
    if (arg === '--head') {
      expectedHead = cleaned[i + 1];
      i += 1;
      if (!expectedHead || !HEX_SHA.test(expectedHead)) return undefined;
    } else if (!pr) {
      pr = arg;
    } else {
      return undefined;
    }
  }
  if (!pr || !/^\d+$/.test(pr)) return undefined;
  return { pr, expectedHead };
}

export async function main(argv, deps = {}) {
  const parsed = parseVerifyArgs(argv);
  if (!parsed) {
    console.error('usage: pnpm gate:verify <pr-number> [--head <sha>]');
    return USAGE_EXIT;
  }
  const { exitCode, message } = await verifyPr(parsed.pr, {
    ...deps,
    ...(parsed.expectedHead === undefined ? {} : { expectedHead: parsed.expectedHead }),
  });
  (exitCode === 0 ? console.log : console.error)(message);
  return exitCode;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  main(process.argv.slice(ARGS_OFFSET), { root }).then((code) => process.exit(code));
}
