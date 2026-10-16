#!/usr/bin/env node
/**
 * Fails when rendered Kubernetes manifests (helm template output) contain secret material:
 * `kind: Secret` objects with data/stringData, PEM blocks, cloud/API tokens, JWT-like strings,
 * or sensitive env vars (PASSWORD|TOKEN|SECRET|KEY) carrying a literal `value:`.
 * Usage: node scripts/check-rendered-secrets.mjs [rendered.yaml]   (stdin when no file is given)
 */
import console from 'node:console';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const STDIN_FD = 0;
const ARGS_OFFSET = 2;
const VALUES_URL = new URL('../deploy/helm/magnet/values.yaml', import.meta.url);
// Mount roots every pod has regardless of the chart's own mtls/secretFiles mounts.
const SYSTEM_ROOTS = ['/var/run', '/run', '/etc', '/tmp'];

const LINE_RULES = [
  { rule: 'PEM block', pattern: /-----BEGIN/ },
  { rule: 'AWS access key', pattern: /AKIA[0-9A-Z]{16}/ },
  { rule: 'API key (sk-ant-)', pattern: /sk-ant-/ },
  { rule: 'API key (sk-)', pattern: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { rule: 'GitHub token', pattern: /ghp_[A-Za-z0-9]{20,}|github_pat_/ },
  { rule: 'JWT-like token', pattern: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./ },
  { rule: 'URL with credentials', pattern: /:\/\/[^/\s:@]*:[^@\s]+@/ },
];

const SENSITIVE_NAME = /PASSWORD|TOKEN|SECRET|KEY/;
// Names that hold locations/durations, not credentials (e.g. ANTHROPIC_SECRET_PATH).
const LOCATION_NAME = /_(PATH|DIR|FILE|URL|TTL)$/;
const NAME_LINE = /^\s*-\s*name:\s*["']?([A-Za-z0-9_]+)["']?\s*$/;
const VALUE_LINE = /^\s*value:\s*(.*?)\s*$/;
const SECRET_KIND = /^kind:\s*Secret\s*$/;
const SECRET_PAYLOAD = /^(data|stringData):/;
const DOC_SEPARATOR = /^---\s*$/;

/**
 * Pattern-based findings for one line.
 * @param {string} text - the line.
 * @param {number} line - 1-based line number.
 * @returns {{line: number, rule: string, text: string}[]} findings.
 */
function patternFindings(text, line) {
  return LINE_RULES.filter(({ pattern }) => pattern.test(text)).map(({ rule }) => ({
    line,
    rule,
    text,
  }));
}

/**
 * Mount roots declared by the chart (mtls.mountPath and secretFiles[].mountPath) plus system roots.
 * @param {string} [valuesText] - values.yaml text; defaults to the chart's generated values.yaml.
 * @returns {string[]} absolute directory roots whose paths are not secret material.
 */
export function mountRoots(valuesText = readFileSync(VALUES_URL, 'utf8')) {
  const services = Object.values(parse(valuesText)?.services ?? {});
  const mounts = services.flatMap((svc) => [
    svc.mtls?.mountPath,
    ...(svc.secretFiles ?? []).map((file) => file.mountPath),
  ]);
  return [...SYSTEM_ROOTS, ...mounts.filter(Boolean)];
}

/**
 * Whether a path equals or lies below one of the roots.
 * @param {string} value - candidate path.
 * @param {string[]} roots - directory roots.
 * @returns {boolean} true when under a root.
 */
function isUnderRoot(value, roots) {
  return roots.some((root) => value === root || value.startsWith(`${root.replace(/\/$/, '')}/`));
}

/**
 * Whether an env entry is a sensitive name carrying a non-location literal.
 * @param {string} name - env var name.
 * @param {string} raw - raw text after `value:`.
 * @param {string[]} roots - allowed mount roots.
 * @returns {boolean} true when it should be flagged.
 */
function isLiteralSecretEnv(name, raw, roots) {
  const value = raw.replace(/^["']|["']$/g, '');
  if (value === '' || isUnderRoot(value, roots)) return false;
  return SENSITIVE_NAME.test(name) && !LOCATION_NAME.test(name);
}

/**
 * Findings for env entries with a literal value instead of valueFrom.
 * @param {string[]} lines - rendered lines.
 * @param {string[]} roots - allowed mount roots.
 * @returns {{line: number, rule: string, text: string}[]} findings.
 */
function envFindings(lines, roots) {
  // 0-based index of the name line -> 1-based number of the value line below it.
  const VALUE_LINE_OFFSET = 2;
  const findings = [];
  lines.forEach((text, index) => {
    const name = NAME_LINE.exec(text)?.[1];
    const value = VALUE_LINE.exec(lines[index + 1] ?? '')?.[1];
    if (!name || value === undefined || !isLiteralSecretEnv(name, value, roots)) return;
    const rule = `literal env value for ${name}`;
    findings.push({ line: index + VALUE_LINE_OFFSET, rule, text: lines[index + 1] });
  });
  return findings;
}

/**
 * Split rendered output into YAML documents.
 * @param {string[]} lines - rendered lines.
 * @returns {{start: number, lines: string[]}[]} documents with their 0-based start line.
 */
function splitDocuments(lines) {
  const docs = [{ start: 0, lines: [] }];
  lines.forEach((text, index) => {
    if (DOC_SEPARATOR.test(text)) docs.push({ start: index + 1, lines: [] });
    else docs[docs.length - 1].lines.push(text);
  });
  return docs;
}

/**
 * Findings for `kind: Secret` documents that carry data or stringData.
 * @param {string[]} lines - rendered lines.
 * @returns {{line: number, rule: string, text: string}[]} findings.
 */
function secretKindFindings(lines) {
  return splitDocuments(lines).flatMap((doc) => {
    const kind = doc.lines.findIndex((text) => SECRET_KIND.test(text));
    if (kind < 0 || !doc.lines.some((text) => SECRET_PAYLOAD.test(text))) return [];
    const rule = 'Secret object with data';
    return [{ line: doc.start + kind + 1, rule, text: doc.lines[kind] }];
  });
}

/**
 * Scan rendered manifests for secret material.
 * @param {string} rendered - helm template output.
 * @param {string[]} [roots] - allowed mount roots; defaults to the chart's roots.
 * @returns {{line: number, rule: string, text: string}[]} findings sorted by line.
 */
export function scanRendered(rendered, roots = mountRoots()) {
  const lines = rendered.split('\n');
  const found = [
    ...lines.flatMap((text, index) => patternFindings(text, index + 1)),
    ...envFindings(lines, roots),
    ...secretKindFindings(lines),
  ];
  return found.sort((a, b) => a.line - b.line);
}

/**
 * CLI entry: scan a file (or stdin), print offending lines, exit 1 on findings.
 * @param {string[]} args - CLI arguments after the script name.
 * @returns {number} process exit code.
 */
export function run(args) {
  const rendered = readFileSync(args[0] ?? STDIN_FD, 'utf8');
  const findings = scanRendered(rendered);
  for (const f of findings) console.error(`line ${f.line}: ${f.rule}: ${f.text.trim()}`);
  return findings.length > 0 ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(run(process.argv.slice(ARGS_OFFSET)));
}
