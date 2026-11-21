import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const script = read('./postgres/init/01-databases.sh');
const envExample = read('../.env.example');

const roles = [
  'temporal',
  'keycloak',
  'magnet',
  'magnet_event_ingestion',
  'magnet_platform_api',
  'magnet_runtime',
  'magnet_agent_worker',
  'magnet_memory_engine',
  'magnet_agent_registry',
  'magnet_task_scheduler',
  'magnet_computer_runtime',
  'magnet_tool_registry',
  'magnet_policy_guard',
];

describe('db bootstrap script', () => {
  it('guards every CREATE ROLE / CREATE DATABASE with an existence check', () => {
    // Whole file, comments stripped; split keeping each statement's terminator.
    const parts = script.replace(/^\s*(--|#).*$/gm, '').split(/(\\gexec|;)/);
    const creates: string[] = [];
    for (let i = 0; i < parts.length; i += 2) {
      // The first heredoc statement carries the psql invocation before it.
      const stmt = parts[i].split("<<'EOSQL'").pop()!.trim();
      if (!/\bCREATE\s+(ROLE|USER|DATABASE)\b/i.test(stmt)) continue;
      creates.push(stmt);
      expect(stmt).toMatch(/^SELECT\b[\s\S]*WHERE NOT EXISTS/);
      expect(parts[i + 1]).toBe('\\gexec');
    }
    expect(creates.length).toBeGreaterThanOrEqual(roles.length + 4);
  });

  it('has strict flags, superuser login, self-grant setting and vector extension', () => {
    expect(script).toContain('-v ON_ERROR_STOP=1');
    expect(script).toContain('--username "$POSTGRES_USER"');
    expect(script).toContain("ALTER ROLE magnet SET createrole_self_grant = 'set, inherit'");
    expect(script).toContain('CREATE EXTENSION IF NOT EXISTS vector');
  });

  it('creates magnet_test idempotently and installs pgvector in it', () => {
    expect(script).toMatch(
      /SELECT 'CREATE DATABASE magnet_test OWNER magnet'\s+WHERE NOT EXISTS \(SELECT 1 FROM pg_database WHERE datname = 'magnet_test'\) \\gexec/,
    );
    expect(script).toMatch(/\\connect magnet_test\s+CREATE EXTENSION IF NOT EXISTS vector;/);
  });

  it.each(roles)('handles role %s idempotently', (role) => {
    expect(script).toContain(`WHERE rolname = '${role}'`);
    const attrs = role === 'magnet' ? 'LOGIN CREATEROLE CREATEDB' : 'LOGIN';
    expect(script).toMatch(new RegExp(`ALTER ROLE ${role} ${attrs} PASSWORD`));
  });

  it('requires TOOL_REGISTRY_DB_PASSWORD everywhere, with no default', () => {
    const compose = read('../docker-compose.yml');
    const required = 'TOOL_REGISTRY_DB_PASSWORD: ${TOOL_REGISTRY_DB_PASSWORD:?set in .env}';
    // Both postgres (initdb on an empty volume) and db-bootstrap (existing volumes) get it.
    expect(compose.split(required)).toHaveLength(3);
    expect(compose).not.toContain('TOOL_REGISTRY_DB_PASSWORD:-');
    const manifest = read('../deploy/services.yaml');
    expect(manifest).toContain('${TOOL_REGISTRY_DB_PASSWORD:?set in .env}');
    expect(manifest).not.toContain('TOOL_REGISTRY_DB_PASSWORD:-');
    expect(envExample).toMatch(/^TOOL_REGISTRY_DB_PASSWORD=$/m);
    // The script is strict (Helm's db-bootstrap Job and CI run it directly), and Helm
    // requires the password from Vault.
    expect(script).toContain('TOOL_REGISTRY_DB_PASSWORD:?');
    expect(read('../deploy/helm/magnet/templates/_helpers.tpl')).toMatch(
      /magnet\.dbPasswordEnvs[\s\S]*\bTOOL_REGISTRY_DB_PASSWORD\b/,
    );
  });

  it('wires POLICY_GUARD_DB_PASSWORD into the script, Compose, Helm, Vault seeding and .env.example', () => {
    expect(script).toContain('POLICY_GUARD_DB_PASSWORD:?');
    expect(script).toContain('-v policy_guard_pw="$POLICY_GUARD_DB_PASSWORD"');
    expect(script).toMatch(/CREATE ROLE %I LOGIN PASSWORD %L', 'magnet_policy_guard'/);
    // No elevated attributes and no role grants: membership is migration 0108's job.
    expect(script).not.toMatch(
      /magnet_policy_guard[^\n]*(CREATEROLE|CREATEDB|SUPERUSER|BYPASSRLS)/,
    );
    expect(script).not.toMatch(/GRANT\s[^;]*magnet_policy_guard/i);
    const compose = read('../docker-compose.yml');
    expect(
      compose.split('POLICY_GUARD_DB_PASSWORD: ${POLICY_GUARD_DB_PASSWORD:?set in .env}'),
    ).toHaveLength(3);
    expect(read('../deploy/helm/magnet/templates/_helpers.tpl')).toMatch(
      /magnet\.dbPasswordEnvs[\s\S]*\bPOLICY_GUARD_DB_PASSWORD\b/,
    );
    expect(read('../deploy/ci/seed-vault.sh')).toContain(
      '[policy-guard]=magnet_policy_guard:policy_guard',
    );
  });

  it('requires every *_DB_PASSWORD variable and documents it in .env.example', () => {
    const vars = [...new Set(script.match(/[A-Z_]+_DB_PASSWORD(?=:\?)/g) ?? [])];
    expect(vars).toHaveLength(roles.length);
    for (const name of vars) {
      expect(envExample).toMatch(new RegExp(`^${name}=`, 'm'));
    }
  });
});
