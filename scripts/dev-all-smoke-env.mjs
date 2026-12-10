#!/usr/bin/env node
/**
 * Generates a throw-away `.env` for the CI `Dev-all smoke` workflow from `.env.example`:
 * random URL-safe secrets, local endpoints and placeholder model/OAuth settings.
 * Usage: `node scripts/dev-all-smoke-env.mjs [--force]` (refuses to overwrite an existing `.env`).
 */
import { randomBytes } from 'node:crypto';
import console from 'node:console';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { OPTIONAL_ENV_KEYS, parseEnv } from './dev-all-env.mjs';

const EXIT_FAIL = 1;
/** `process.argv` entries before the user's arguments (node binary, script path). */
const ARGV_SKIP = 2;
const SECRET_BYTES = 24;
const DB_PASSWORD_SUFFIX = '_DB_PASSWORD';
const KEYCLOAK_ISSUER = 'http://localhost:8080/realms/magnet';
const PLACEHOLDER_HOST = 'https://example.invalid';

/** Keys (besides `*_DB_PASSWORD`) whose value is a random secret. */
const SECRET_KEYS = Object.freeze([
  'POSTGRES_PASSWORD',
  'KEYCLOAK_ADMIN_PASSWORD',
  'VAULT_DEV_ROOT_TOKEN',
  'VAULT_MODEL_GATEWAY_TOKEN',
  'VAULT_OAUTH_BROKER_TOKEN',
  'VAULT_EGRESS_PROXY_TOKEN',
  'MINIO_ROOT_PASSWORD',
  'MINIO_PLATFORM_API_PASSWORD',
  'MINIO_AGENT_WORKER_PASSWORD',
  'MINIO_COMPUTER_RUNTIME_PASSWORD',
  'MINIO_MEMORY_ENGINE_PASSWORD',
  'COMPUTER_TICKET_SECRET',
]);

/** Keys with a fixed value (local endpoints, usernames, placeholders). */
const FIXED_VALUES = Object.freeze({
  POSTGRES_USER: 'postgres',
  KEYCLOAK_ADMIN_USER: 'admin',
  MINIO_ROOT_USER: 'minioadmin',
  // Host processes cannot run Firecracker (root, /dev/kvm): computer-runtime uses the fake.
  VM_DRIVER: 'fake',
  COMPUTER_VMS_AVAILABLE: 'false',
  NATIVE_DEVELOPMENT: 'true',
  SHARED_SYNC_WRITE_SCOPE: 'off',
  SHARED_RELEASE_SWEEP: 'off',
  BRAIN_JOB_INTERVAL_MS: '0',
  AGENT_MESSAGE_MAX_HOPS: '6',
  AGENT_MAX_TOOL_ROUNDS: '200',
  AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS: '10000000',
  AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS: '100000000',
  OIDC_ISSUER: KEYCLOAK_ISSUER,
  OIDC_AUDIENCE: 'magnet-api',
  // agent-registry, model-gateway and memory-engine serve gRPC over mTLS only.
  REGISTRY_URL: 'https://localhost:4101',
  MODEL_GATEWAY_URL: 'https://localhost:4102',
  MEMORY_ENGINE_URL: 'https://localhost:4103',
  TEMPORAL_ADDRESS: 'localhost:7233',
  TEMPORAL_PAYLOAD_STRICT: 'false',
  VAULT_ADDR: 'https://localhost:8210',
  // A throw-away install: retire the deprecated shared token at once (#819), so the smoke also
  // proves nothing still needs it.
  VAULT_REVOKE_SHARED_TOKEN: '1',
  MODEL_FRONTIER:
    'anthropic:claude-sonnet-4-5,openai:gpt-5,openrouter:anthropic/claude-sonnet-4.5,gemini:gemini-4-hydrogen',
  MODEL_CHEAP:
    'anthropic:claude-haiku-4-5,openai:gpt-5-mini,openrouter:anthropic/claude-haiku-4.5,gemini:gemini-3.5-flash-lite',
  CLAUDE_SUBSCRIPTION_AVAILABLE: 'true',
  ANTHROPIC_OAUTH_CLIENT_ID: 'smoke-placeholder-anthropic',
  ANTHROPIC_OAUTH_AUTHORIZE_URL: `${PLACEHOLDER_HOST}/anthropic/authorize`,
  ANTHROPIC_OAUTH_TOKEN_URL: `${PLACEHOLDER_HOST}/anthropic/token`,
  ANTHROPIC_OAUTH_REDIRECT_URI: `${PLACEHOLDER_HOST}/anthropic/callback`,
  OPENAI_OAUTH_CLIENT_ID: 'smoke-placeholder-openai',
  OPENAI_OAUTH_AUTHORIZE_URL: `${PLACEHOLDER_HOST}/openai/authorize`,
  OPENAI_OAUTH_TOKEN_URL: `${PLACEHOLDER_HOST}/openai/token`,
  OPENAI_OAUTH_REDIRECT_URI: 'http://localhost:1455/auth/callback',
  CHATGPT_BASE_URL: `${PLACEHOLDER_HOST}/chatgpt`,
  OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1',
  GEMINI_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai',
  GEMINI_API: 'interactions',
  GEMINI_INTERACTIONS_BASE_URL: 'https://generativelanguage.googleapis.com',
  ANTHROPIC_CACHE_TTL: '5m',
  ANTHROPIC_CACHE_TTL_STABLE: '1h',
  WEB_ORIGIN: 'http://localhost:5173',
  VITE_OIDC_ISSUER: KEYCLOAK_ISSUER,
  VITE_OIDC_CLIENT_ID: 'magnet-web',
  VITE_PLATFORM_API_URL: 'http://localhost:4000',
  VITE_PLATFORM_WS_URL: 'ws://localhost:4000',
  VITE_EVENT_INGESTION_URL: 'http://localhost:4010',
});

/**
 * Whether a key holds a random secret.
 * @param {string} key - env key.
 * @returns {boolean} true for passwords, tokens and root credentials.
 */
function isSecretKey(key) {
  return key.endsWith(DB_PASSWORD_SUFFIX) || SECRET_KEYS.includes(key);
}

/**
 * Default secret generator.
 * @returns {string} URL-safe random hex.
 */
function defaultRandomHex() {
  return randomBytes(SECRET_BYTES).toString('hex');
}

/**
 * Value for a non-secret key.
 * @param {string} key - env key.
 * @param {Record<string, string>} secrets - generated secrets by key.
 * @returns {string} the value.
 * @throws {Error} when the key is unknown to this builder.
 */
function valueFor(key, secrets) {
  if (Object.hasOwn(FIXED_VALUES, key)) return FIXED_VALUES[key];
  if (OPTIONAL_ENV_KEYS.includes(key)) return '';
  // Never the deprecated shared token (#819). Services get their own token from the manifest; this
  // host-only fallback gets the least-privileged one (egress-proxy: read only).
  if (key === 'VAULT_TOKEN') return secrets.VAULT_EGRESS_PROXY_TOKEN;
  if (key === 'DATABASE_URL') {
    return `postgres://magnet:${secrets.MAGNET_DB_PASSWORD}@localhost:5432/magnet`;
  }
  throw new Error(
    `dev-all-smoke-env: no smoke value for ${key}; add it to scripts/dev-all-smoke-env.mjs`,
  );
}

/**
 * Build the smoke `.env` text.
 * @param {string} exampleText - `.env.example` content.
 * @param {() => string} [randomHex] - secret generator (one call per secret key).
 * @returns {string} dotenv text with a trailing newline.
 * @throws {Error} naming a key the builder does not know.
 */
export function buildSmokeEnv(exampleText, randomHex = defaultRandomHex) {
  const keys = Object.keys(parseEnv(exampleText));
  const secrets = {};
  for (const key of keys) if (isSecretKey(key)) secrets[key] = randomHex();
  const lines = keys.map((key) => `${key}=${secrets[key] ?? valueFor(key, secrets)}`);
  return `${lines.join('\n')}\n`;
}

/**
 * CLI: write the repo-root `.env` from `.env.example`.
 * @param {string[]} argv - arguments after the script path.
 * @returns {number} exit code.
 */
function cli(argv) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const target = resolve(root, '.env');
  if (existsSync(target) && !argv.includes('--force')) {
    console.error(`${target} already exists; pass --force to overwrite it.`);
    return EXIT_FAIL;
  }
  const text = buildSmokeEnv(readFileSync(resolve(root, '.env.example'), 'utf8'));
  writeFileSync(target, text);
  console.log(`Wrote ${target} (${Object.keys(parseEnv(text)).length} keys)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = cli(process.argv.slice(ARGV_SKIP));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = EXIT_FAIL;
  }
}
