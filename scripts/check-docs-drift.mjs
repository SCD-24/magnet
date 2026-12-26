#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { isEntry } from './is-entry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARGS_OFFSET = 2;
const USAGE_EXIT = 2;

const DOC_MAPPINGS = [
  { match: /^services\/platform-api\/src\//, docs: ['docs/reference/api.md'] },
  { match: /^db\/migrations\//, docs: ['docs/reference/data-model.md'] },
  { match: /^(?:deploy\/|docker-compose\.yml|\.env\.example)/, docs: ['docs/self-hosting.md'] },
  {
    match: /^(?:services\/computer-runtime\/|services\/vm-daemon\/)/,
    docs: ['docs/architecture/agent-computer.md'],
  },
  { match: /^services\/policy-guard\/src\//, docs: ['services/policy-guard/README.md'] },
  { match: /^services\/egress-proxy\/src\//, docs: ['services/egress-proxy/README.md'] },
  {
    match: /^services\/agent-runtime\/src\/.*room/,
    docs: ['docs/architecture/group-rooms.md'],
  },
  {
    match: /^(?:services\/task-scheduler\/src\/|services\/agent-runtime\/src\/.*routine)/,
    docs: ['docs/architecture/routines.md'],
  },
  {
    match: /^apps\/web-app\/src\/(?:theme|settings\/|brain\/)/,
    docs: ['docs/design/visual-spec.md'],
  },
  {
    match: /^packages\/api-contract\/src\/(?:agent-templates|setups|builtin-skills\/)/,
    docs: ['docs/reference/native-development.md'],
  },
];

function walkMarkdown(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkMarkdown(full, out);
    else if (ent.name.endsWith('.md')) out.push(full);
  }
  return out;
}

export function checkServiceCounts(root = ROOT) {
  const servicesDir = path.join(root, 'services');
  const dirs = readdirSync(servicesDir).filter((d) =>
    statSync(path.join(servicesDir, d)).isDirectory(),
  );
  const tsCount = dirs.filter((d) => existsSync(path.join(servicesDir, d, 'package.json'))).length;
  const rsCount = dirs.filter((d) => existsSync(path.join(servicesDir, d, 'Cargo.toml'))).length;
  const readme = readFileSync(path.join(root, 'README.md'), 'utf8');
  const expected = `${String(tsCount)} TypeScript, ${String(rsCount)} Rust`;
  const problems = [];
  if (!readme.includes(expected)) {
    problems.push(`README.md service counts drifted: expected "${expected}"`);
  }
  for (const dir of dirs) {
    if (!existsSync(path.join(servicesDir, dir, 'README.md'))) {
      problems.push(`services/${dir}/README.md is missing`);
    }
  }
  return problems;
}

export function checkRustToolchainMention(root = ROOT) {
  const toolchain = readFileSync(path.join(root, 'rust-toolchain.toml'), 'utf8');
  const match = /channel\s*=\s*"([^"]+)"/.exec(toolchain);
  if (!match) return ['rust-toolchain.toml has no channel'];
  const version = match[1];
  const readme = readFileSync(path.join(root, 'README.md'), 'utf8');
  return readme.includes(version)
    ? []
    : [`README.md does not mention rust-toolchain.toml channel ${version}`];
}

export function checkRelativeLinks(root = ROOT) {
  const files = [
    path.join(root, 'README.md'),
    path.join(root, 'CONTRIBUTING.md'),
    ...walkMarkdown(path.join(root, 'docs')),
  ].filter((f) => existsSync(f));
  const problems = [];
  for (const file of files) {
    const stripped = readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '');
    for (const match of stripped.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const raw = (match[1] ?? '').trim().split(/\s+/)[0] ?? '';
      if (!raw || /^(?:https?:|mailto:|#|magnet:)/i.test(raw)) continue;
      const target = raw.split('#')[0]?.split('?')[0] ?? '';
      if (!target) continue;
      const resolved = path.resolve(path.dirname(file), target);
      if (!existsSync(resolved)) {
        problems.push(`${path.relative(root, file)} -> broken link (${raw})`);
      }
    }
  }
  return problems;
}

export function suggestDocsForChangedFiles(files) {
  const suggested = new Set();
  for (const file of files) {
    for (const rule of DOC_MAPPINGS) {
      if (!rule.match.test(file)) continue;
      for (const doc of rule.docs) suggested.add(doc);
    }
  }
  return [...suggested].sort();
}

export function checkAllDocs(root = ROOT) {
  return [
    ...checkServiceCounts(root),
    ...checkRustToolchainMention(root),
    ...checkRelativeLinks(root),
  ];
}

function diffSuggestions(base, root = ROOT) {
  const res = spawnSync('git', ['diff', '--name-only', base], { cwd: root, encoding: 'utf8' });
  if (res.status !== 0) {
    console.error(`git diff --name-only ${base} failed: ${String(res.stderr ?? '').trim()}`);
    return 2;
  }
  const files = res.stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const docs = suggestDocsForChangedFiles(files);
  const untouched = docs.filter((doc) => !files.includes(doc));
  console.log(JSON.stringify({ changedCount: files.length, docs, untouched }, null, 2));
  return 0;
}

function main(argv) {
  const diffIdx = argv.indexOf('--diff');
  if (diffIdx !== -1) {
    const base = argv[diffIdx + 1] ?? 'origin/main';
    if (base.startsWith('-')) {
      console.error('usage: node scripts/check-docs-drift.mjs [--diff [<base>]]');
      return USAGE_EXIT;
    }
    return diffSuggestions(base);
  }
  const problems = checkAllDocs();
  if (problems.length > 0) {
    for (const p of problems) console.error(`docs-drift: ${p}`);
    return 1;
  }
  console.log('docs-drift: OK');
  return 0;
}

if (isEntry(process.argv[1], import.meta.url)) {
  process.exit(main(process.argv.slice(ARGS_OFFSET)));
}
