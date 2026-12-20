#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import console from 'node:console';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { OPTIONAL_ENV_KEYS, parseEnv } from './dev-all-env.mjs';

const EXIT_FAIL = 1;
const ARGV_SKIP = 2;
const SECRET_BYTES = 24;
const DB_PASSWORD_SUFFIX = '_DB_PASSWORD';
const KEYCLOAK_ISSUER = 'http://localhost:8080/realms/magnet';
const PLACEHOLDER_HOST = 'https://example.invalid';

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

const FIXED_VALUES = Object.freeze({
  POSTGRES_USER: 'postgres',
  KEYCLOAK_ADMIN_USER: 'admin',
  MINIO_ROOT_USER: 'minioadmin',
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
  REGISTRY_URL: 'https://localhost:4101',
  MODEL_GATEWAY_URL: 'https://localhost:4102',
  MEMORY_ENGINE_URL: 'https://localhost:4103',
  TEMPORAL_ADDRESS: 'localhost:7233',
  TEMPORAL_PAYLOAD_STRICT: 'false',
  VAULT_ADDR: 'https://localhost:8210',
  VAULT_REVOKE_SHARED_TOKEN: '1',
  MODEL_FRONTIER:
    'anthropic:claude-sonnet-4-5,openai:gpt-5,openrouter:anthropic/claude-sonnet-4.5,gemini:gemini-4-carbon',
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

function isSecretKey(key) {
  return key.endsWith(DB_PASSWORD_SUFFIX) || SECRET_KEYS.includes(key);
}

function defaultRandomHex() {
  return randomBytes(SECRET_BYTES).toString('hex');
}

function valueFor(key, secrets) {
  if (Object.hasOwn(FIXED_VALUES, key)) return FIXED_VALUES[key];
  if (OPTIONAL_ENV_KEYS.includes(key)) return '';
  if (key === 'VAULT_TOKEN') return secrets.VAULT_EGRESS_PROXY_TOKEN;
  if (key === 'DATABASE_URL') {
    return `postgres://magnet:${secrets.MAGNET_DB_PASSWORD}@localhost:5432/magnet`;
  }
  throw new Error(
    `dev-all-smoke-env: no smoke value for ${key}; add it to scripts/dev-all-smoke-env.mjs`,
  );
}

export function buildSmokeEnv(exampleText, randomHex = defaultRandomHex) {
  const keys = Object.keys(parseEnv(exampleText));
  const secrets = {};
  for (const key of keys) if (isSecretKey(key)) secrets[key] = randomHex();
  const lines = keys.map((key) => `${key}=${secrets[key] ?? valueFor(key, secrets)}`);
  return `${lines.join('\n')}\n`;
}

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
