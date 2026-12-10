/**
 * Pure `.env` helpers for `pnpm dev:all`: dotenv parsing, validation against `.env.example`,
 * error reporting and Docker Compose style `${VAR}` interpolation. Performs no I/O.
 */

const QUOTES = ['"', "'"];
const EXPORT_PREFIX = /^export\s+/;
const INLINE_COMMENT = /(^|\s)#.*$/;
const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])([^}]*))?\}/g;
const MIN_QUOTED_LENGTH = 2;

/**
 * Keys that may be empty or absent in `.env`: documented as optional in `.env.example`
 * (POSTGRES_PORT, MAGNET_IMAGE_TAG, SLACK_*), treated as unset when empty by the model-gateway
 * config (MODEL_ALLOWLIST, CLAUDE_SUBSCRIPTION_AVAILABLE: empty is off). MAGNET_TLS_DIR is
 * only read by Compose `--profile apps`; dev:all uses infra/tls/dev-all. OIDC_DISCOVERY_URL and
 * OIDC_JWKS_URL are treated as unset when empty (host processes fetch discovery from OIDC_ISSUER
 * itself; compose falls back to its default JWKS URL).
 * COMPUTER_URL may stay unset (the manifest sets it); COMPUTER_TICKET_SECRET is required, as
 * platform-api's compose.env requires it. VM_DRIVER, COMPUTER_VMS_AVAILABLE, VM_IMAGE_VERSION and
 * AGENT_VM_IMAGE_DIR default in the manifest or in dev-all-services (VM_DRIVER=fake runs
 * computer-runtime without KVM). The SHARED_FILES_*
 * settings are opt-in. WEB_SEARCH_PROVIDER may be empty:
 * the manifests then default it to `brave`, and each user turns web search on with their own key.
 * VITE_TOOL_REQUEST_URL may be empty: the web app then links "Request a tool" to its built-in
 * issue template URL. OAUTH_REDIRECT_URI defaults in the manifest; OAUTH_CLIENT_ID_GITHUB and
 * OAUTH_CLIENT_SECRET_GITHUB are opt-in (empty disables GitHub sign-in in the oauth-broker).
 * EGRESS_VM_PRIVATE_HOST_ALLOWLIST, EGRESS_EXTRA_CA_CERTS_HOST_PATH and
 * COMPUTER_VM_EXTRA_CA_CERTS_HOST_PATH are opt-in (empty keeps the feature off).
 * BRAIN_JOB_INTERVAL_MS may be empty or absent.
 * WAKE_MAX_* (computer-runtime wake caps) may be empty: empty keeps the manifest default (30, 5).
 * OIDC_ALLOW_INSECURE_HTTP may be empty (empty refuses a plaintext OIDC URL in production).
 * ROUTINE_GRANT_MODE may be empty (Compose's `:-shadow` default then applies; #860).
 * RETRIEVAL_EMBEDDING_MODEL may be empty (empty = no deployment embedding model).
 * MAGNET_FIRST_USER_ADMIN may be empty (empty is off; only `install.sh local` sets 1).
 * MAGNET_LICENSE_KEY may be empty (empty means no key: unregistered, 1 account; #977).
 * MAGNET_LICENSE_SERVER_URL may be empty (empty means no lease request: unregistered, 1 account).
 * MAGNET_GIT_SHA and MAGNET_BUILT_AT are only baked into images (empty shows no version).
 * MAGNET_RESTART_POLICY is only read by Compose (empty means `no`).
 * VAULT_SERVICES_TOKEN_TTL and VAULT_SERVICES_TOKEN_MAX_TTL are only read by the Compose vault-init one-shot (empty means 87600h).
 * VAULT_REVOKE_SHARED_TOKEN is only read by vault-init too (empty keeps the deprecated shared token).
 * AGENT_MESSAGE_MAX_HOPS may be empty (empty means 6: the compose default; agent-runtime rejects
 * an empty value, so dev-all-services drops empties and keeps the manifest value). The
 * WORK_ITEM_* keys are the same: empty keeps the manifest default (wakes off, 12, 6, 24 hours).
 */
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

/**
 * Parse the value part of an assignment: strip one pair of matching quotes, or else a trailing
 * ` # comment`.
 * @param {string} raw - text after the first `=`.
 * @returns {string} the value.
 */
function parseValue(raw) {
  const trimmed = raw.trim();
  const first = trimmed.charAt(0);
  const quoted =
    trimmed.length >= MIN_QUOTED_LENGTH && QUOTES.includes(first) && trimmed.endsWith(first);
  if (quoted) return trimmed.slice(1, -1);
  return trimmed.replace(INLINE_COMMENT, '').trim();
}

/**
 * Parse dotenv text. Blank lines and `#` comments are ignored; later duplicates win.
 * @param {string} text - file content.
 * @returns {Record<string, string>} variables in file order.
 */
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

/**
 * Compare `.env` against `.env.example`: every example key must be present and non-blank.
 * @param {string} exampleText - `.env.example` content.
 * @param {string} envText - `.env` content.
 * @param {readonly string[]} [optional] - keys never reported.
 * @returns {{ missing: string[], empty: string[] }} offending keys, in example order.
 */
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

/**
 * Render a validation result as a human-readable message.
 * @param {{ missing: string[], empty: string[] }} result - output of {@link validateEnv}.
 * @returns {string} multi-line message, or '' when nothing is wrong.
 */
export function formatEnvReport({ missing, empty }) {
  if (missing.length === 0 && empty.length === 0) return '';
  const lines = ['.env is incomplete (compare with .env.example):'];
  if (missing.length > 0) lines.push(`  missing keys (${missing.length}): ${missing.join(', ')}`);
  if (empty.length > 0) lines.push(`  empty keys (${empty.length}): ${empty.join(', ')}`);
  lines.push('Fill them in and re-run `pnpm dev:all`.');
  return lines.join('\n');
}

/**
 * Resolve one `${NAME<op>arg}` reference.
 * @param {string} name - variable name.
 * @param {string | undefined} op - `:-`, `-`, `:?`, `?` or undefined.
 * @param {string | undefined} arg - default value or error message.
 * @param {Record<string, string>} env - variables.
 * @returns {string} the replacement text.
 * @throws {Error} when a `?` / `:?` variable is unset.
 */
function resolveReference(name, op, arg, env) {
  const found = Object.hasOwn(env, name) ? env[name] : undefined;
  if (op === undefined) return found ?? '';
  const unset = found === undefined || (op.startsWith(':') && found === '');
  if (!unset) return found;
  if (op.endsWith('?')) throw new Error(`${name}: ${arg || 'is required'}`);
  return arg ?? '';
}

/**
 * Expand Compose style references: `${VAR}`, `${VAR:-d}`, `${VAR-d}`, `${VAR:?msg}`, `${VAR?msg}`.
 * Colon variants treat an empty value as unset; the others only treat an absent value as unset.
 * @param {string} value - text with references.
 * @param {Record<string, string>} env - variables.
 * @returns {string} expanded text.
 * @throws {Error} when a `?` / `:?` variable is unset.
 */
export function interpolate(value, env) {
  return value.replace(REFERENCE, (_match, name, op, arg) => resolveReference(name, op, arg, env));
}
