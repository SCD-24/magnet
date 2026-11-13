import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { checkContract } from './tofu/scripts/check-contract.mjs';

const tofuDir = fileURLToPath(new URL('./tofu', import.meta.url));
const script = join(tofuDir, 'scripts', 'check-contract.mjs');

const OUTPUTS = ['pg_dsn_secret_ref', 'kubeconfig', 'ingress_hostname', 'vault_addr']
  .map((o) => `output "${o}" {\n  value = "x"\n}\n`)
  .join('\n');
const BACKEND = 'terraform {\n  backend "s3" {\n    use_lockfile = true\n  }\n}\n';
const encryption = (kp: string) =>
  `terraform {\n  encryption {\n    key_provider "${kp}" "main" {\n    }\n    state {\n      enforced = true\n    }\n    plan {\n      enforced = true\n    }\n  }\n}\n`;

const baseFiles = (): Record<string, string> => ({
  'providers/none/outputs.tf': OUTPUTS,
  'envs/dev/backend.tf': BACKEND,
  'envs/dev/encryption.tf': encryption('pbkdf2'),
  'envs/dev/outputs.tf': OUTPUTS,
  'envs/staging/backend.tf': BACKEND,
  'envs/staging/encryption.tf': encryption('aws_kms'),
  'envs/staging/outputs.tf': OUTPUTS,
  'modules/cluster/main.tf': '# nothing cloud-specific\n',
});

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture(overrides: Record<string, string> = {}): string {
  const tmp = mkdtempSync(join(tmpdir(), 'tofu-'));
  temps.push(tmp);
  for (const [rel, content] of Object.entries({ ...baseFiles(), ...overrides })) {
    const file = join(tmp, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return tmp;
}

const errorsFor = (overrides: Record<string, string>) =>
  checkContract(fixture(overrides)).join('\n');

describe('tofu contract check', () => {
  it('passes on the committed tree (CLI)', () => {
    const r = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('tofu contract check passed');
    expect(r.status).toBe(0);
  });

  it('passes on the committed tree (in-process)', () => {
    expect(checkContract(tofuDir)).toEqual([]);
  });

  it('passes on the minimal fixture', () => {
    expect(checkContract(fixture())).toEqual([]);
  });

  it('fails when an env declares an aws resource', () => {
    expect(errorsFor({ 'envs/dev/bad.tf': 'resource "aws_s3_bucket" "x" {}\n' })).toContain(
      'cloud-specific block',
    );
  });

  it('fails when a provider has an extra output in another file', () => {
    expect(errorsFor({ 'providers/none/extra.tf': 'output "leak" {\n  value = 1\n}\n' })).toContain(
      'extra [leak]',
    );
  });

  it('fails when an env is missing a contract output', () => {
    expect(
      errorsFor({ 'envs/dev/outputs.tf': 'output "kubeconfig" {\n  value = 1\n}\n' }),
    ).toContain('envs/dev: outputs must be exactly the contract');
  });

  it('fails when modules require a cloud provider', () => {
    const versions =
      'terraform {\n  required_providers {\n    aws = {\n      source = "hashicorp/aws"\n    }\n  }\n}\n';
    expect(errorsFor({ 'modules/cluster/versions.tf': versions })).toContain(
      'cloud provider in required_providers',
    );
  });

  it('fails when envs use a cloud module source', () => {
    const main = 'module "vpc" {\n  source = "terraform-aws-modules/vpc/aws"\n}\n';
    expect(errorsFor({ 'envs/dev/main.tf': main })).toContain('cloud module source');
    const gmain = 'module "x" {\n  source = "terraform-google-modules/network/google"\n}\n';
    expect(errorsFor({ 'modules/cluster/g.tf': gmain })).toContain('cloud module source');
  });

  it('fails on *.tf.json in envs or modules', () => {
    expect(errorsFor({ 'modules/cluster/x.tf.json': '{}' })).toContain('*.tf.json');
    expect(errorsFor({ 'envs/dev/x.tf.json': '{}' })).toContain('*.tf.json');
  });

  it('requires aws_kms key_provider for staging and prod', () => {
    expect(errorsFor({ 'envs/staging/encryption.tf': encryption('pbkdf2') })).toContain(
      'envs/staging: key_provider must be aws_kms',
    );
    expect(
      errorsFor({
        'envs/prod/backend.tf': BACKEND,
        'envs/prod/encryption.tf': encryption('pbkdf2'),
        'envs/prod/outputs.tf': OUTPUTS,
      }),
    ).toContain('envs/prod: key_provider must be aws_kms');
  });

  it('rejects credentials in the s3 backend', () => {
    const backend =
      'terraform {\n  backend "s3" {\n    use_lockfile = true\n    access_key = "AKIA"\n  }\n}\n';
    expect(errorsFor({ 'envs/dev/backend.tf': backend })).toContain(
      'must not contain access_key/secret_key/token',
    );
  });

  it('catches secret_key after a nested block in the backend', () => {
    const backend =
      'terraform {\n  backend "s3" {\n    use_lockfile = true\n    assume_role {\n      role_arn = "r"\n    }\n    secret_key = "x"\n  }\n}\n';
    expect(errorsFor({ 'envs/dev/backend.tf': backend })).toContain(
      'must not contain access_key/secret_key/token',
    );
  });

  it('accepts use_lockfile after a nested block in the backend', () => {
    const backend =
      'terraform {\n  backend "s3" {\n    assume_role {\n      role_arn = "r"\n    }\n    use_lockfile = true\n  }\n}\n';
    expect(errorsFor({ 'envs/dev/backend.tf': backend })).toBe('');
  });

  it('requires PostgreSQL 18 on every postgres backend', () => {
    const pins = (major: string) => ({
      'providers/aws/outputs.tf': OUTPUTS,
      'providers/gcp/outputs.tf': OUTPUTS,
      'providers/aws/main.tf': `resource "x" "pg" {\n  engine_version = "${major}"\n}\n`,
      'providers/gcp/main.tf': `resource "x" "pg" {\n  database_version = "POSTGRES_${major}"\n}\n`,
      'modules/postgres/variables.tf': `variable "pg_image" {\n  default = "ghcr.io/cloudnative-pg/postgresql:${major}.1-1-standard-bookworm@sha256:x"\n}\n`,
    });
    expect(errorsFor(pins('18'))).toBe('');
    const errors = errorsFor(pins('16'));
    expect(errors).toContain('providers/aws/main.tf: RDS engine_version must pin PostgreSQL 18');
    expect(errors).toContain(
      'providers/gcp/main.tf: Cloud SQL database_version must pin PostgreSQL 18',
    );
    expect(errors).toContain('modules/postgres/variables.tf: CNPG pg_image must pin PostgreSQL 18');
    expect(errorsFor({ 'providers/aws/main.tf': 'resource "x" "pg" {\n}\n' })).toContain(
      'RDS engine_version must pin PostgreSQL 18 (found [])',
    );
  });

  it('fails when only state encryption is enforced', () => {
    const enc =
      'terraform {\n  encryption {\n    key_provider "pbkdf2" "main" {\n    }\n    state {\n      enforced = true\n    }\n  }\n}\n';
    expect(errorsFor({ 'envs/dev/encryption.tf': enc })).toContain(
      'enforced = true for state and plan',
    );
  });

  it('requires use_lockfile and enforced encryption', () => {
    expect(
      errorsFor({
        'envs/dev/backend.tf': 'terraform {\n  backend "s3" {\n    bucket = "b"\n  }\n}\n',
      }),
    ).toContain('use_lockfile = true');
    expect(errorsFor({ 'envs/dev/encryption.tf': 'terraform {\n}\n' })).toContain(
      'no encryption block',
    );
  });
});
