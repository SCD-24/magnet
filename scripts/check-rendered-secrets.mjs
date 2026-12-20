#!/usr/bin/env node
import console from 'node:console';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const STDIN_FD = 0;
const ARGS_OFFSET = 2;
const VALUES_URL = new URL('../deploy/helm/magnet/values.yaml', import.meta.url);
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
const LOCATION_NAME = /_(PATH|DIR|FILE|URL|TTL)$/;
const NAME_LINE = /^\s*-\s*name:\s*["']?([A-Za-z0-9_]+)["']?\s*$/;
const VALUE_LINE = /^\s*value:\s*(.*?)\s*$/;
const SECRET_KIND = /^kind:\s*Secret\s*$/;
const SECRET_PAYLOAD = /^(data|stringData):/;
const DOC_SEPARATOR = /^---\s*$/;

function patternFindings(text, line) {
  return LINE_RULES.filter(({ pattern }) => pattern.test(text)).map(({ rule }) => ({
    line,
    rule,
    text,
  }));
}

export function mountRoots(valuesText = readFileSync(VALUES_URL, 'utf8')) {
  const services = Object.values(parse(valuesText)?.services ?? {});
  const mounts = services.flatMap((svc) => [
    svc.mtls?.mountPath,
    ...(svc.secretFiles ?? []).map((file) => file.mountPath),
  ]);
  return [...SYSTEM_ROOTS, ...mounts.filter(Boolean)];
}

function isUnderRoot(value, roots) {
  return roots.some((root) => value === root || value.startsWith(`${root.replace(/\/$/, '')}/`));
}

function isLiteralSecretEnv(name, raw, roots) {
  const value = raw.replace(/^["']|["']$/g, '');
  if (value === '' || isUnderRoot(value, roots)) return false;
  return SENSITIVE_NAME.test(name) && !LOCATION_NAME.test(name);
}

function envFindings(lines, roots) {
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

function splitDocuments(lines) {
  const docs = [{ start: 0, lines: [] }];
  lines.forEach((text, index) => {
    if (DOC_SEPARATOR.test(text)) docs.push({ start: index + 1, lines: [] });
    else docs[docs.length - 1].lines.push(text);
  });
  return docs;
}

function secretKindFindings(lines) {
  return splitDocuments(lines).flatMap((doc) => {
    const kind = doc.lines.findIndex((text) => SECRET_KIND.test(text));
    if (kind < 0 || !doc.lines.some((text) => SECRET_PAYLOAD.test(text))) return [];
    const rule = 'Secret object with data';
    return [{ line: doc.start + kind + 1, rule, text: doc.lines[kind] }];
  });
}

export function scanRendered(rendered, roots = mountRoots()) {
  const lines = rendered.split('\n');
  const found = [
    ...lines.flatMap((text, index) => patternFindings(text, index + 1)),
    ...envFindings(lines, roots),
    ...secretKindFindings(lines),
  ];
  return found.sort((a, b) => a.line - b.line);
}

export function run(args) {
  const rendered = readFileSync(args[0] ?? STDIN_FD, 'utf8');
  const findings = scanRendered(rendered);
  for (const f of findings) console.error(`line ${f.line}: ${f.rule}: ${f.text.trim()}`);
  return findings.length > 0 ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(run(process.argv.slice(ARGS_OFFSET)));
}
