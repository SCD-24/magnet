#!/usr/bin/env node
/**
 * Replays the destination gate over an egress decision log and a tasks CSV.
 * Usage: node scripts/replay-egress-gate.mjs <decision-log> <tasks.csv> [--allow-file <path>]
 * Each `egress.decision` line is joined to a run by agent_id and a timestamp inside the task
 * window. Prints the approval cards the gate would show under two cases, or three with an allow
 * file of exact hosts, one per line. The numbers describe the given sample only.
 */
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

/**
 * Normalizes a hostname as crates/service-kit/src/host.rs does: ASCII letters lower-cased and one
 * trailing dot stripped. Non-ASCII characters are kept.
 * @param {string} host - raw host.
 * @returns {string} normalized host.
 */
export function normalizeHost(host) {
  return String(host)
    .replace(ASCII_UPPER, (s) => s.toLowerCase())
    .replace(TRAILING_DOT, '');
}

/**
 * Reads an allow file: one exact host per line. Blank lines are ignored.
 * @param {string} text - the whole allow file.
 * @returns {Set<string>} normalized hosts.
 */
export function parseAllowFile(text) {
  const hosts = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .map(normalizeHost);
  return new Set(hosts);
}

/**
 * Parses a line as JSON, or returns null.
 * @param {string} line - one log line.
 * @returns {object | null} parsed value, or null when the line is not JSON.
 */
function parseJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/**
 * Reads one log line as an egress decision. Fields follow the default tracing JSON layout:
 * the event fields sit under `fields`, and `target` and `timestamp` are top-level.
 * @param {string} line - one log line.
 * @returns {{ ts: number, agentId: string, host: string } | null} the decision, or null when the
 *   line is not JSON, not an egress.decision, or names no host.
 */
export function parseDecision(line) {
  const entry = parseJson(line);
  if (entry?.target !== DECISION_TARGET) return null;
  const fields = entry.fields ?? {};
  const host = normalizeHost(fields.host ?? '');
  if (host === '') return null;
  return { ts: Date.parse(entry.timestamp), agentId: String(fields.agent_id ?? ''), host };
}

/**
 * Splits a log into egress decisions and a count of skipped lines. Blank lines are ignored.
 * @param {string} text - the whole log file.
 * @returns {{ decisions: object[], skipped: number }} decisions in file order, and the number of
 *   non-blank lines that were skipped.
 */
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

/**
 * Reads one tasks CSV row.
 * @param {string} row - a non-blank row with the five CSV_COLUMNS, no commas inside fields.
 * @returns {{ runId: string, agentId: string, startMs: number, endMs: number }} the task.
 */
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

/**
 * Reads the tasks CSV. The header must be task_id,run_id,agent_id,started_at,finished_at.
 * @param {string} text - the whole CSV file.
 * @returns {{ runId: string, agentId: string, startMs: number, endMs: number }[]} the tasks.
 */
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

/**
 * Tells whether a decision falls inside a task's window for the same agent.
 * @param {{ ts: number, agentId: string }} decision - a parsed decision.
 * @param {{ agentId: string, startMs: number, endMs: number }} task - a parsed task.
 * @returns {boolean} true when the agent matches and the timestamp is inside the window.
 */
function matchesTask(decision, task) {
  return (
    decision.agentId !== '' &&
    decision.agentId === task.agentId &&
    decision.ts >= task.startMs &&
    decision.ts <= task.endMs
  );
}

/**
 * Adds a host to the run that a task belongs to, creating the run on first sight.
 * @param {Map<string, object>} runs - runs keyed by agent and run id.
 * @param {{ runId: string, agentId: string, startMs: number }} task - the matched task.
 * @param {string} host - normalized destination host.
 */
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

/**
 * Joins each decision to the run whose task has its agent_id and a timestamp inside its window.
 * A decision inside several windows joins the first task in the CSV.
 * @param {{ ts: number, agentId: string, host: string }[]} decisions - parsed decisions.
 * @param {{ runId: string, agentId: string, startMs: number, endMs: number }[]} tasks - tasks.
 * @returns {{ runs: Map<string, object>, unmatched: number }} runs with their distinct hosts, and
 *   the count of decisions that matched no run.
 */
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

/**
 * Counts the approval cards of one run under the cases, and records its hosts as carded
 * for its agent.
 * @param {{ agentId: string, runId: string, hosts: Set<string> }} run - a run.
 * @param {Map<string, Set<string>>} carded - hosts already carded, per agent.
 * @param {Set<string>} allowed - normalized listed hosts; empty when no allow file is given.
 * @returns {object} the run's host counts and cards per case.
 */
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

/**
 * Simulates the gate over runs in start order. Memory is per agent: a host carded for an agent
 * in an earlier run is remembered for that agent.
 * @param {Map<string, object>} runs - runs from joinRuns.
 * @param {Set<string>} allowed - normalized listed hosts.
 * @returns {object[]} per-run results in start order.
 */
export function simulate(runs, allowed) {
  const ordered = [...runs.values()].sort((a, b) => a.startMs - b.startMs);
  const carded = new Map();
  return ordered.map((run) => simulateRun(run, carded, allowed));
}

/**
 * Renders one run's line of the report.
 * @param {object} run - a result from simulate.
 * @param {boolean} withListed - whether the listed-hosts case is reported.
 * @returns {string} the line.
 */
function formatRun(run, withListed) {
  const { cards } = run;
  return (
    `  run ${run.runId} agent ${run.agentId}: hosts=${run.hosts} new=${run.fresh} ` +
    `outside=${run.outside} cards none=${cards.none} remembered=${cards.remembered}` +
    (withListed ? ` listed=${cards.listed}` : '')
  );
}

/**
 * Sums one card case over all runs.
 * @param {object[]} runs - results from simulate.
 * @param {'none' | 'remembered' | 'listed'} key - the case.
 * @returns {number} total cards.
 */
function totalCards(runs, key) {
  return runs.reduce((sum, run) => sum + run.cards[key], 0);
}

/**
 * Finds the run with the most distinct hosts. The earliest run wins a tie.
 * @param {object[]} runs - results from simulate.
 * @returns {object | null} the worst run, or null when there are no runs.
 */
function worstRun(runs) {
  return runs.reduce((best, run) => (best === null || run.hosts > best.hosts ? run : best), null);
}

/**
 * Renders the whole report.
 * @param {{ runs: object[], skipped: number, unmatched: number, withListed: boolean }} summary -
 *   replay results; withListed is true when an allow file was given.
 * @returns {string} the report text.
 */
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

/**
 * Runs the replay over the text of the two inputs.
 * @param {string} logText - the decision log, one JSON object per line.
 * @param {string} tasksText - the tasks CSV.
 * @param {string | null} [allowText] - the allow file text, or null for no allowed hosts.
 * @returns {string} the report text.
 */
export function replay(logText, tasksText, allowText = null) {
  const { decisions, skipped } = parseLog(logText);
  const { runs, unmatched } = joinRuns(decisions, parseTasks(tasksText));
  const withListed = allowText !== null;
  const allowed = withListed ? parseAllowFile(allowText) : new Set();
  return formatReport({ runs: simulate(runs, allowed), skipped, unmatched, withListed });
}

/**
 * Command line entry: reads the files named in argv and prints the report.
 * @param {string[]} argv - the decision log path, the tasks CSV path, and optionally
 *   `--allow-file <path>`.
 */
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
