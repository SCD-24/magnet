import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const path = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const TLS_CHECK = path('../deploy/ci/check-temporal-tls.sh');
const WEBHOOK_WAIT = path('../deploy/ci/wait-cnpg-webhook.sh');

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kind-smoke-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function command(name: string, body: string): void {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}`);
  chmodSync(file, 0o755);
}

function run(script: string, env: Record<string, string>): { status: number | null; out: string } {
  const res = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env['PATH'] ?? ''}`, FAKE_DIR: dir, ...env },
  });
  return { status: res.status, out: res.stdout + res.stderr };
}

const TLS_KUBECTL = `args="$*"
case "$args" in
  *" rollout status "* | *" wait "* | *" logs "* | *" -- mkdir "*) ;;
  *" get secret "*) printf -- '-----BEGIN FAKE-----' | base64 -w0 ;;
  *" exec -i "*) sha256sum > "$FAKE_DIR/copied" ;;
  *" -- sha256sum "*) cat "$FAKE_DIR/copied" ;;
  *"-u TEMPORAL_TLS_CLIENT_CERT_PATH"*) echo 'server requires client certificate'; exit 1 ;;
  *"operator cluster health"*) echo SERVING ;;
  *"agent-runtime.crt"*"workflow list"* | *"task-scheduler.crt"*"workflow start"*) echo ok ;;
  *" temporal "*) echo 'PermissionDenied: Request unauthorized.'; exit 1 ;;
  *" get jobs "*) echo temporal-namespace-1 ;;
  *" get job/"*) echo "$JOB_DONE" ;;
  *"-l app.kubernetes.io/instance=magnet,app.kubernetes.io/name=temporal,app.kubernetes.io/component=frontend "*) echo "$FRONTEND_READY" ;;
  *" get pods "*"name=agent-runtime"*)
    echo read >> "$FAKE_DIR/reads"
    id=$RUNTIME_ID
    [ "$(wc -l < "$FAKE_DIR/reads")" -lt 2 ] || id=$RUNTIME_ID_LATER
    printf 'agent-runtime-0\\t%s\\ttrue\\t%s\\t%s\\tError\\n' "$id" "$STARTED" "$RUNTIME_ENDED" ;;
  *" get pods "*) printf 'client-0\\tc1\\ttrue\\t%s\\t0\\t-\\n' "$STARTED" ;;
  *) echo "fake kubectl: unexpected: $args" >&2; exit 98 ;;
esac
`;

describe('check-temporal-tls.sh client restarts', () => {
  const jobDone = Math.floor(Date.now() / 1000) - 300;

  function check(over: Record<string, string>): { status: number | null; out: string } {
    command('kubectl', TLS_KUBECTL);
    command('jq', 'cat\n');
    command('sleep', '');
    return run(TLS_CHECK, {
      JOB_DONE: String(jobDone),
      FRONTEND_READY: String(jobDone - 5),
      STARTED: String(jobDone + 100),
      RUNTIME_ENDED: '0',
      RUNTIME_ID: 'r1',
      RUNTIME_ID_LATER: 'r1',
      ...over,
    });
  }

  it('accepts a client that gave up while the public frontend was not Ready yet', () => {
    const res = check({
      FRONTEND_READY: String(jobDone + 22),
      RUNTIME_ENDED: String(jobDone + 21),
    });
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('ok   agent-runtime: same container Ready');
  });

  it.each([
    ['the frontend was Ready before the namespace existed', -5, 21],
    ['the frontend became Ready after the namespace existed', 22, 43],
  ])('fails a client that ended over 20 s after both were there: %s', (_, ready, ended) => {
    const res = check({
      FRONTEND_READY: String(jobDone + ready),
      RUNTIME_ENDED: String(jobDone + ended),
    });
    expect(res.status, res.out).toBe(1);
    expect(res.out).toContain('::error::agent-runtime: agent-runtime-0 ended (Error)');
  });

  it('fails when a client container is replaced while watched, however late the frontend was', () => {
    const res = check({ FRONTEND_READY: String(jobDone + 22), RUNTIME_ID_LATER: 'r2' });
    expect(res.status, res.out).toBe(1);
    expect(res.out).toContain('::error::agent-runtime: its container changed while watched');
  });

  it('fails when no public frontend pod is Ready', () => {
    const res = check({ FRONTEND_READY: '' });
    expect(res.status, res.out).toBe(1);
    expect(res.out).toContain('::error::no temporal-frontend pod is Ready');
  });
});

describe('wait-cnpg-webhook.sh', () => {
  const REFUSED = 'failed calling webhook "mcluster.cnpg.io": connect: connection refused';

  function wait(refusals: number): { status: number | null; out: string; calls: string[] } {
    command(
      'kubectl',
      `echo "$*" >> "$FAKE_DIR/calls"
cat > "$FAKE_DIR/manifest"
[ "$(wc -l < "$FAKE_DIR/calls")" -gt ${refusals} ] || { echo '${REFUSED}' >&2; exit 1; }
echo 'cluster.postgresql.cnpg.io/webhook-probe created (server dry run)'
`,
    );
    command('sleep', '');
    const res = run(WEBHOOK_WAIT, {});
    return { ...res, calls: readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') };
  }

  it('returns once the API server reaches the webhook, and creates nothing', () => {
    const res = wait(2);
    expect(res.status, res.out).toBe(0);
    expect(res.calls).toHaveLength(3);
    for (const call of res.calls) expect(call).toContain('--dry-run=server');
    expect(parse(readFileSync(join(dir, 'manifest'), 'utf8'))).toMatchObject({
      apiVersion: 'postgresql.cnpg.io/v1',
      kind: 'Cluster',
    });
  });

  it('fails with the last answer when the webhook never answers', () => {
    const res = wait(1000);
    expect(res.status, res.out).toBe(1);
    expect(res.out).toContain('::error::');
    expect(res.out).toContain(REFUSED);
  });

  it('runs in the smoke job after the operator is installed and before the full apply', () => {
    const workflow = parse(readFileSync(path('../.github/workflows/infra.yml'), 'utf8')) as {
      jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
    };
    const step = workflow.jobs['smoke-kind']?.steps.find((s) =>
      s.name?.startsWith('Apply smoke add-ons'),
    );
    const lines = (step?.run ?? '').split('\n');
    const operator = lines.findIndex((l) =>
      l.includes('-target=module.smoke.module.postgres.helm_release.cnpg'),
    );
    const waited = lines.findIndex((l) => l.includes('deploy/ci/wait-cnpg-webhook.sh'));
    const full = lines.findIndex((l) => l.startsWith('tofu apply') && !l.includes('-target'));
    expect(operator).toBeGreaterThanOrEqual(0);
    expect(waited).toBeGreaterThan(operator);
    expect(full).toBeGreaterThan(waited);
  });
});
