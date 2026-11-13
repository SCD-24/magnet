#!/usr/bin/env node
// Static contract check for infra/tofu (no dependencies).
// Usage: node check-contract.mjs [tofuRoot]
import { readdirSync, readFileSync, statSync, existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import console from 'node:console';
import process from 'node:process';

/** argv index of the optional tofuRoot argument. */
const ROOT_ARG_INDEX = 2;
/** Encryption must be enforced for both state and plan. */
const REQUIRED_ENFORCED_BLOCKS = 2;
const CONTRACT = ['pg_dsn_secret_ref', 'kubeconfig', 'ingress_hostname', 'vault_addr'];
const CLOUD_BLOCK =
  /^\s*(?:(?:resource|data)\s+"(?:aws|google|hcloud|azurerm)_[^"]*"|provider\s+"(?:aws|google|hcloud|azurerm)")/m;
const CLOUD_REQUIRED_PROVIDER = /^\s*(?:aws|google|hcloud|azurerm)\s*=\s*\{/m;
const CLOUD_MODULE_SOURCE =
  /^\s*source\s*=\s*"[^"]*(?:terraform-aws-modules|terraform-google-modules)\//m;
const SECRET_BACKEND_KEY = /^\s*(?:access_key|secret_key|token)\s*=/m;
const KMS_ENVS = ['staging', 'prod'];
/** PostgreSQL major version every backend pins. */
const PG_MAJOR = '18';
/** Where each Postgres backend pins its major version; checked when the file's directory exists. */
const PG_PINS = [
  {
    file: 'providers/aws/main.tf',
    what: 'RDS engine_version',
    re: /^\s*engine_version\s*=\s*"(\d+)/gm,
  },
  {
    file: 'providers/gcp/main.tf',
    what: 'Cloud SQL database_version',
    re: /^\s*database_version\s*=\s*"POSTGRES_(\d+)"/gm,
  },
  {
    file: 'modules/postgres/variables.tf',
    what: 'CNPG pg_image',
    re: /"ghcr\.io\/cloudnative-pg\/postgresql:(\d+)\./gm,
  },
];

function subdirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => !n.startsWith('.') && statSync(join(dir, n)).isDirectory())
    .sort();
}

function listFiles(dir, accept) {
  const out = [];
  for (const n of readdirSync(dir)) {
    if (n === '.terraform' || n === 'node_modules') continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...listFiles(p, accept));
    else if (accept(n)) out.push(p);
  }
  return out;
}

const tfFiles = (dir) => listFiles(dir, (n) => n.endsWith('.tf'));
const readAll = (files) => files.map((f) => readFileSync(f, 'utf8')).join('\n');

/** (a) providers/* and envs/* declare exactly the contract outputs across all .tf files. */
function checkOutputs(root, errors) {
  for (const group of ['providers', 'envs']) {
    for (const name of subdirs(join(root, group))) {
      const text = readAll(tfFiles(join(root, group, name)));
      const found = [...text.matchAll(/^\s*output\s+"([^"]+)"/gm)].map((m) => m[1]);
      const missing = CONTRACT.filter((o) => !found.includes(o));
      const extra = found.filter((o) => !CONTRACT.includes(o));
      if (missing.length || extra.length || found.length !== CONTRACT.length) {
        errors.push(
          `${group}/${name}: outputs must be exactly the contract: missing [${missing}] extra [${extra}]`,
        );
      }
    }
  }
}

/** Cloud-specific content checks for one .tf file under envs/ or modules/. */
function checkCloudFile(file, rel, group, errors) {
  if (file.endsWith('.tf.json')) {
    errors.push(`${rel}: *.tf.json not allowed in ${group}/`);
    return;
  }
  const text = readFileSync(file, 'utf8');
  if (CLOUD_BLOCK.test(text)) errors.push(`${rel}: cloud-specific block not allowed in ${group}/`);
  if (CLOUD_REQUIRED_PROVIDER.test(text)) {
    errors.push(`${rel}: cloud provider in required_providers not allowed in ${group}/`);
  }
  if (CLOUD_MODULE_SOURCE.test(text)) {
    errors.push(`${rel}: cloud module source not allowed in ${group}/`);
  }
}

/** (b) no cloud-specific content in envs/ or modules/. */
function checkCloudFree(root, errors) {
  for (const group of ['envs', 'modules']) {
    const dir = join(root, group);
    if (!existsSync(dir)) continue;
    for (const file of listFiles(dir, (n) => n.endsWith('.tf') || n.endsWith('.tf.json'))) {
      checkCloudFile(file, file.slice(root.length + 1), group, errors);
    }
  }
}

/** Body of the `backend "s3" { ... }` block, found by brace counting; null when absent. */
function s3BackendBody(text) {
  const open = /backend\s+"s3"\s*\{/.exec(text);
  if (!open) return null;
  const start = open.index + open[0].length;
  let depth = 1;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(start, i);
  }
  return text.slice(start);
}

/** s3 backend must lock and carry no credentials. */
function checkBackend(name, text, errors) {
  const backend = s3BackendBody(text);
  if (backend === null) {
    errors.push(`envs/${name}: no s3 backend`);
    return;
  }
  if (!/^\s*use_lockfile\s*=\s*true\s*$/m.test(backend)) {
    errors.push(`envs/${name}: s3 backend must set use_lockfile = true`);
  }
  if (SECRET_BACKEND_KEY.test(backend)) {
    errors.push(`envs/${name}: s3 backend must not contain access_key/secret_key/token`);
  }
}

/** Encryption enforced for state and plan; aws_kms only in KMS envs. */
function checkEncryption(name, text, errors) {
  if (!/^\s*encryption\s*\{/m.test(text)) errors.push(`envs/${name}: no encryption block`);
  const enforced = (text.match(/^\s*enforced\s*=\s*true\s*$/gm) ?? []).length;
  if (enforced < REQUIRED_ENFORCED_BLOCKS) {
    errors.push(`envs/${name}: encryption must be enforced = true for state and plan`);
  }
  if (!KMS_ENVS.includes(name)) return;
  const providers = [...text.matchAll(/^\s*key_provider\s+"([^"]+)"/gm)].map((m) => m[1]);
  if (!providers.length || providers.some((p) => p !== 'aws_kms')) {
    errors.push(`envs/${name}: key_provider must be aws_kms`);
  }
}

/** (d) every Postgres backend pins major version PG_MAJOR. */
function checkPostgresMajor(root, errors) {
  for (const { file, what, re } of PG_PINS) {
    const path = join(root, file);
    if (!existsSync(dirname(path))) continue;
    const found = existsSync(path)
      ? [...readFileSync(path, 'utf8').matchAll(re)].map((m) => m[1])
      : [];
    if (!found.length || found.some((v) => v !== PG_MAJOR)) {
      errors.push(`${file}: ${what} must pin PostgreSQL ${PG_MAJOR} (found [${found}])`);
    }
  }
}

/**
 * Check the tofu tree rooted at `root`.
 * @param {string} root
 * @returns {string[]} error messages (empty when the contract holds)
 */
export function checkContract(root) {
  const errors = [];
  checkOutputs(root, errors);
  checkCloudFree(root, errors);
  // (c) envs: s3 backend with use_lockfile and no credentials, encryption enforced
  for (const name of subdirs(join(root, 'envs'))) {
    const text = readAll(tfFiles(join(root, 'envs', name)));
    checkBackend(name, text, errors);
    checkEncryption(name, text, errors);
  }
  checkPostgresMajor(root, errors);
  return errors;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const root = resolve(
    process.argv[ROOT_ARG_INDEX] ?? join(dirname(fileURLToPath(import.meta.url)), '..'),
  );
  const errors = checkContract(root);
  if (errors.length) {
    console.error(`tofu contract check failed:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
    process.exit(1);
  }
  console.log('tofu contract check passed');
}
