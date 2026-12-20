#!/usr/bin/env node
/* global process, console */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const DECISION_TARGET = 'egress.decision';
const CSV_COLUMNS = ['task_id', 'run_id', 'agent_id', 'started_at', 'finished_at'];
const TRAILING_DOT = /\.$/;
const ASCII_UPPER = /[A-Z]+/g;
const USAGE =
  'usage: node scripts/replay-egress-gate.mjs <decision-log> <tasks.csv> [--allow-file <path>]';
const USAGE_EXIT = 2;
const LIMIT =
  'limit: the numbers describe the sample given only, not any other user, system or period.';
const POSITIONAL_ARGS = 2;

export function normalizeHost(host) {
  return String(host)
    .replace(ASCII_UPPER, (s) => s.toLowerCase())
    .replace(TRAILING_DOT, '');
}

export function parseAllowFile(text) {
  const hosts = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .map(normalizeHost);
  return new Set(hosts);
}

function parseJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function parseDecision(line) {
  const entry = parseJson(line);
  if (entry?.target !== DECISION_TARGET) return null;
  const fields = entry.fields ?? {};
  const host = normalizeHost(fields.host ?? '');
  if (host === '') return null;
  return { ts: Date.parse(entry.timestamp), agentId: String(fields.agent_id ?? ''), host };
}

export function parseLog(text) {
  const decisions = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const decision = parseDecision(line);
    if (decision) decisions.push(decision);
    else skipped += 1;
  }
  return { decisions, skipped };
}

function parseTaskRow(row) {
  const cells = row.split(',').map((c) => c.trim());
  if (cells.length !== CSV_COLUMNS.length) throw new Error(`bad tasks CSV row: ${row}`);
  const [, runId, agentId, started, finished] = cells;
  const startMs = Date.parse(started);
  const endMs = Date.parse(finished);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
    throw new Error(`bad timestamp in tasks CSV row: ${row}`);
  }
  return { runId, agentId, startMs, endMs };
}

export function parseTasks(text) {
  const [header, ...rows] = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  if (header !== CSV_COLUMNS.join(',')) {
    throw new Error(`tasks CSV header must be ${CSV_COLUMNS.join(',')}`);
  }
  return rows.map(parseTaskRow);
}

function matchesTask(decision, task) {
  return (
    decision.agentId !== '' &&
    decision.agentId === task.agentId &&
    decision.ts >= task.startMs &&
    decision.ts <= task.endMs
  );
}

function addHost(runs, task, host) {
  const key = JSON.stringify([task.agentId, task.runId]);
  const run = runs.get(key) ?? {
    agentId: task.agentId,
    runId: task.runId,
    startMs: task.startMs,
    hosts: new Set(),
  };
  run.startMs = Math.min(run.startMs, task.startMs);
  run.hosts.add(host);
  runs.set(key, run);
}

export function joinRuns(decisions, tasks) {
  const runs = new Map();
  let unmatched = 0;
  for (const decision of decisions) {
    const task = tasks.find((t) => matchesTask(decision, t));
    if (task) addHost(runs, task, decision.host);
    else unmatched += 1;
  }
  return { runs, unmatched };
}

function simulateRun(run, carded, allowed) {
  const known = carded.get(run.agentId) ?? new Set();
  const hosts = [...run.hosts];
  const fresh = hosts.filter((h) => !known.has(h));
  for (const host of hosts) known.add(host);
  carded.set(run.agentId, known);
  return {
    agentId: run.agentId,
    runId: run.runId,
    hosts: hosts.length,
    fresh: fresh.length,
    outside: hosts.filter((h) => !allowed.has(h)).length,
    cards: {
      none: hosts.length,
      remembered: fresh.length,
      listed: fresh.filter((h) => !allowed.has(h)).length,
    },
  };
}

export function simulate(runs, allowed) {
  const ordered = [...runs.values()].sort((a, b) => a.startMs - b.startMs);
  const carded = new Map();
  return ordered.map((run) => simulateRun(run, carded, allowed));
}

function formatRun(run, withListed) {
  const { cards } = run;
  return (
    `  run ${run.runId} agent ${run.agentId}: hosts=${run.hosts} new=${run.fresh} ` +
    `outside=${run.outside} cards none=${cards.none} remembered=${cards.remembered}` +
    (withListed ? ` listed=${cards.listed}` : '')
  );
}

function totalCards(runs, key) {
  return runs.reduce((sum, run) => sum + run.cards[key], 0);
}

function worstRun(runs) {
  return runs.reduce((best, run) => (best === null || run.hosts > best.hosts ? run : best), null);
}

export function formatReport({ runs, skipped, unmatched, withListed }) {
  const worst = worstRun(runs);
  const worstLine = worst
    ? `worst run: ${worst.runId} (agent ${worst.agentId}) with ${worst.hosts} hosts`
    : 'worst run: none';
  return [
    'Egress gate replay',
    `runs seen: ${runs.length}`,
    `runs with an outside host: ${runs.filter((r) => r.outside > 0).length}`,
    `lines skipped (not JSON or not egress.decision): ${skipped}`,
    `lines matching no run: ${unmatched}`,
    'per run, in start order (hosts = distinct, new = not carded before by this agent):',
    ...runs.map((run) => formatRun(run, withListed)),
    `cards, nothing remembered: ${totalCards(runs, 'none')}`,
    `cards, exact hosts remembered: ${totalCards(runs, 'remembered')}`,
    ...(withListed ? [`cards, listed hosts allowed: ${totalCards(runs, 'listed')}`] : []),
    worstLine,
    LIMIT,
  ].join('\n');
}

export function replay(logText, tasksText, allowText = null) {
  const { decisions, skipped } = parseLog(logText);
  const { runs, unmatched } = joinRuns(decisions, parseTasks(tasksText));
  const withListed = allowText !== null;
  const allowed = withListed ? parseAllowFile(allowText) : new Set();
  return formatReport({ runs: simulate(runs, allowed), skipped, unmatched, withListed });
}

function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { 'allow-file': { type: 'string' } },
    });
  } catch {
    parsed = null;
  }
  if (parsed === null || parsed.positionals.length !== POSITIONAL_ARGS) {
    console.error(USAGE);
    process.exitCode = USAGE_EXIT;
    return;
  }
  const [logPath, tasksPath] = parsed.positionals;
  const allowPath = parsed.values['allow-file'];
  const allowText = allowPath === undefined ? null : readFileSync(allowPath, 'utf8');
  console.log(replay(readFileSync(logPath, 'utf8'), readFileSync(tasksPath, 'utf8'), allowText));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
