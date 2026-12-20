const QUOTES = ['"', "'"];
const EXPORT_PREFIX = /^export\s+/;
const INLINE_COMMENT = /(^|\s)#.*$/;
const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])([^}]*))?\}/g;
const MIN_QUOTED_LENGTH = 2;

export const OPTIONAL_ENV_KEYS = Object.freeze([
  'POSTGRES_PORT',
  'MAGNET_BIND_ADDR',
  'VAULT_SERVICES_TOKEN_TTL',
  'VAULT_SERVICES_TOKEN_MAX_TTL',
  'VAULT_REVOKE_SHARED_TOKEN',
  'MAGNET_ADMIN_EMAILS',
  'MAGNET_FIRST_USER_ADMIN',
  'MAGNET_LICENSE_KEY',
  'MAGNET_LICENSE_SERVER_URL',
  'MAGNET_IMAGE_TAG',
  'MAGNET_RESTART_POLICY',
  'SLACK_SIGNING_SECRET',
  'SLACK_BOT_TOKEN',
  'MODEL_ALLOWLIST',
  'CLAUDE_SUBSCRIPTION_AVAILABLE',
  'MAGNET_TLS_DIR',
  'MAGNET_GIT_SHA',
  'MAGNET_BUILT_AT',
  'OIDC_DISCOVERY_URL',
  'OIDC_JWKS_URL',
  'OIDC_ALLOW_INSECURE_HTTP',
  'ROUTINE_GRANT_MODE',
  'COMPUTER_URL',
  'VM_DRIVER',
  'COMPUTER_VMS_AVAILABLE',
  'FIRECRACKER_MEM_MIB',
  'FIRECRACKER_MAX_MEM_MIB',
  'FIRECRACKER_WORKSPACE_GIB',
  'FIRECRACKER_MAX_WORKSPACE_GIB',
  'FIRECRACKER_VCPUS',
  'AGENT_MESSAGE_MAX_HOPS',
  'AGENT_MESSAGE_MAX_WAKES_PER_CORRELATION',
  'ROOM_MAX_WAKES_PER_MESSAGE',
  'WORK_ITEM_WAKES_ENABLED',
  'WORK_ITEM_MAX_WAKES_PER_ITEM',
  'WORK_ITEM_MAX_WAKES_PER_RECIPIENT',
  'WORK_ITEM_WAKE_WINDOW_HOURS',
  'WORK_ITEM_PURGE_ENABLED',
  'WORK_ITEM_PURGE_INTERVAL_MINUTES',
  'WORK_ITEM_PURGE_RETENTION_DAYS',
  'TASK_RECONCILE_MODE',
  'TASK_RECONCILE_INTERVAL_MINUTES',
  'TASK_RECONCILE_MIN_AGE_MINUTES',
  'TASK_RECONCILE_NOT_FOUND_MIN_AGE_HOURS',
  'WAKE_MAX_PENDING_PER_USER',
  'WAKE_MAX_PENDING_PER_AGENT',
  'VM_IMAGE_VERSION',
  'AGENT_VM_IMAGE_DIR',
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_PUBLIC_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
  'SHARED_FILES_S3_BUCKET',
  'SHARED_FILES_QUOTA_BYTES',
  'TEMPORAL_PAYLOAD_KEY',
  'WEB_SEARCH_PROVIDER',
  'VITE_TOOL_REQUEST_URL',
  'OAUTH_REDIRECT_URI',
  'OAUTH_CLIENT_ID_GITHUB',
  'OAUTH_CLIENT_SECRET_GITHUB',
  'EGRESS_VM_PRIVATE_HOST_ALLOWLIST',
  'EGRESS_EXTRA_CA_CERTS_HOST_PATH',
  'COMPUTER_VM_EXTRA_CA_CERTS_HOST_PATH',
  'RETRIEVAL_EMBEDDING_MODEL',
  'BRAIN_JOB_INTERVAL_MS',
]);

function parseValue(raw) {
  const trimmed = raw.trim();
  const first = trimmed.charAt(0);
  const quoted =
    trimmed.length >= MIN_QUOTED_LENGTH && QUOTES.includes(first) && trimmed.endsWith(first);
  if (quoted) return trimmed.slice(1, -1);
  return trimmed.replace(INLINE_COMMENT, '').trim();
}

export function parseEnv(text) {
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const eq = trimmed.indexOf('=');
    if (trimmed.startsWith('#') || eq === -1) continue;
    const key = trimmed.slice(0, eq).replace(EXPORT_PREFIX, '').trim();
    if (key !== '') env[key] = parseValue(trimmed.slice(eq + 1));
  }
  return env;
}

export function validateEnv(exampleText, envText, optional = OPTIONAL_ENV_KEYS) {
  const env = parseEnv(envText);
  const missing = [];
  const empty = [];
  for (const key of Object.keys(parseEnv(exampleText))) {
    if (optional.includes(key)) continue;
    if (!Object.hasOwn(env, key)) missing.push(key);
    else if (env[key].trim() === '') empty.push(key);
  }
  return { missing, empty };
}

export function formatEnvReport({ missing, empty }) {
  if (missing.length === 0 && empty.length === 0) return '';
  const lines = ['.env is incomplete (compare with .env.example):'];
  if (missing.length > 0) lines.push(`  missing keys (${missing.length}): ${missing.join(', ')}`);
  if (empty.length > 0) lines.push(`  empty keys (${empty.length}): ${empty.join(', ')}`);
  lines.push('Fill them in and re-run `pnpm dev:all`.');
  return lines.join('\n');
}

function resolveReference(name, op, arg, env) {
  const found = Object.hasOwn(env, name) ? env[name] : undefined;
  if (op === undefined) return found ?? '';
  const unset = found === undefined || (op.startsWith(':') && found === '');
  if (!unset) return found;
  if (op.endsWith('?')) throw new Error(`${name}: ${arg || 'is required'}`);
  return arg ?? '';
}

export function interpolate(value, env) {
  return value.replace(REFERENCE, (_match, name, op, arg) => resolveReference(name, op, arg, env));
}
