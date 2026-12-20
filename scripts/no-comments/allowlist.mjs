export const LANGUAGES = {
  '.ts': 'ts',
  '.tsx': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.js': 'ts',
  '.mjs': 'ts',
  '.cjs': 'ts',
  '.rs': 'rust',
  '.go': 'go',
  '.sql': 'sql',
  '.sh': 'shell',
  '.tf': 'hcl',
  '.hcl': 'hcl',
  '.tfvars': 'hcl',
  '.css': 'css',
  '.toml': 'toml',
};

export const EXCLUDED_PREFIXES = [
  'proto/spire/',
  'proto/vendor/',
  'packages/guard-proto/src/gen/',
  'node_modules/',
  'target/',
  'packages/api-contract/src/builtin-skills/sources/',
  'services/connector-runner/src/connectors/fixtures/',
];

export const EXCLUDED_SEGMENTS = ['/node_modules/', '/target/', '/dist/', '/src/gen/'];

const TS_DIRECTIVES = [
  /^\/\/\/\s*<(reference|amd-module|amd-dependency)\b/,
  /^\/\/\s*eslint-(disable|enable)/,
  /^\/\*\s*eslint(-disable|-enable|-env|\s)/,
  /^\/\*\s*(global|globals|exported)\s/,
  /^\/\/\s*@ts-(expect-error|ignore|nocheck|check)\b/,
  /^\/\*+\s*@ts-(expect-error|ignore|nocheck|check)\b/,
  /^\/\*+\s*@(jest|vitest)-environment\b/,
  /^\/\/\s*@(jest|vitest)-environment\b/,
  /^\/(\/|\*+)\s*@jsx(ImportSource|Runtime|Frag)?\b/,
  /^\/[/*][#@]\s*source(Mapping)?URL=/,
  /^\/[/*]\s*(biome-ignore|noinspection)\b/,
  /^\/\/\s*prettier-ignore\b/,
  /^\/\*\s*prettier-ignore\b/,
  /^\/[/*]\s*(c8|v8|istanbul)\s+(ignore|disable|enable)\b/,
  /^\/\*\s*(webpack[A-Za-z]+|@vite-ignore)\b/,
  /^\/\*\s*[#@]__(PURE|NO_SIDE_EFFECTS)__\s*\*\/$/,
];

const GO_DIRECTIVES = [
  /^\/\/go:/,
  /^\/\/\s*\+build\b/,
  /^\/\/line\s/,
  /^\/\/export\s/,
  /^\/\/nolint\b/,
];

const SHELL_DIRECTIVES = [
  /^#\s*shellcheck\s/,
  /^#\s*syntax=/,
  /^#\s*shfmt\b/,
  /^#\s*(vim|vi|ex):/,
  /^#\s*-\*-.*-\*-$/,
];

const CSS_DIRECTIVES = [
  /^\/\*\s*stylelint-(disable|enable)\b/,
  /^\/\*[#@]\s*sourceMappingURL=/,
  /^\/\*!/,
];

const TOML_DIRECTIVES = [/^#:schema\s/, /^#\s*taplo:/];

const PROVENANCE =
  /Copyright|SPDX-License-Identifier|Licensed under|(?<![\w-])(MIT|Apache-2\.0|BSD-[23]-Clause)(?![\w-])/;

const PINNED_HEADERS = {
  'infra/temporal-server/main.go': [
    '// Magnet Temporal server: the start-up of go.temporal.io/server v1.32.3 cmd/server/main.go (MIT, Copyright (c)',
    "// 2025 Temporal Technologies Inc.) with one change: the frontend authorizer and claim mapper are Magnet's",
    '// (package authz, #946) instead of the ones chosen by the `global.authorization` config block.',
  ].join('\n'),
};

const HELP_SED = /sed -n '2,\/(\^[^/]+)\/p' "\$\{BASH_SOURCE\[0\]\}"/g;

const DIRECTIVES = {
  ts: TS_DIRECTIVES,
  go: GO_DIRECTIVES,
  rust: [],
  sql: [],
  shell: SHELL_DIRECTIVES,
  dockerfile: [],
  dockerignore: [],
  hcl: [],
  css: CSS_DIRECTIVES,
  toml: TOML_DIRECTIVES,
};

const DOCKERFILE_NAME = /(^|\/)([^/]+\.)?Dockerfile$/;
const DOCKERIGNORE_NAME = /(^|\/)([^/]*\.)?dockerignore$/;

export function languageOf(path) {
  if (DOCKERFILE_NAME.test(path)) return 'dockerfile';
  if (DOCKERIGNORE_NAME.test(path)) return 'dockerignore';
  const dot = path.lastIndexOf('.');
  return dot === -1 ? null : (LANGUAGES[path.slice(dot)] ?? null);
}

export function isExcluded(path) {
  if (EXCLUDED_PREFIXES.some((p) => path.startsWith(p))) return true;
  return EXCLUDED_SEGMENTS.some((s) => `/${path}`.includes(s));
}

export function isDirective(language, commentText) {
  return DIRECTIVES[language].some((re) => re.test(commentText));
}

export function hasPinnedHeader(path) {
  return Object.hasOwn(PINNED_HEADERS, path);
}

export function pinnedHeaderEnd(path, text) {
  if (!hasPinnedHeader(path)) return -1;
  const header = PINNED_HEADERS[path];
  return text.startsWith(`${header}\n`) ? header.length : -1;
}

export function isProvenance(groupText) {
  return PROVENANCE.test(groupText);
}

export function helpHeaderEnd(text) {
  let end = -1;
  for (const m of text.matchAll(HELP_SED)) {
    const stop = new RegExp(m[1], 'm').exec(text);
    if (stop && stop.index + stop[0].length > end) end = stop.index + stop[0].length;
  }
  return end;
}

export function isSafetyGroup(language, groupText, textAfterGroup) {
  if (language !== 'rust') return false;
  if (!/^\/\/\s*SAFETY:/.test(groupText)) return false;
  return /^[^;{}]*\bunsafe\b/.test(textAfterGroup.replace(/^\s*(#\[[^\]]*\]\s*)*/, ''));
}
