import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

/**
 * #946 step 5: one chart value (temporalPayload.strict) is the rollback for the three decoding services, and an
 * optional PrometheusRule fires on plaintext decoded (strict off) and on refused payloads (strict on).
 * Render tests only: nothing here ran against Prometheus or a live Temporal.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const KIND = ['-f', join(chart, 'ci/kind-values.yaml')];
const DECODERS = ['agent-runtime', 'agent-worker', 'task-scheduler'];
const STRICT = 'TEMPORAL_PAYLOAD_STRICT';

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
// CI must render the chart; the no-skipped-tests gate would otherwise only notice a skip.
const helmRequired = process.env['CI'] === 'true';
const runIf = helmAvailable || helmRequired;

interface Doc {
  kind?: string;
  metadata?: { name?: string; labels?: Record<string, string> };
  spec?: {
    template?: { spec?: { containers?: { env?: { name: string; value?: string }[] }[] } };
    groups?: {
      rules: { alert: string; expr: string; for?: string; labels: { severity: string } }[];
    }[];
  };
}

function helm(...args: string[]): { status: number | null; docs: Doc[]; stderr: string } {
  const res = spawnSync(
    'helm',
    ['template', 'magnet', chart, '--namespace', 'magnet', ...KIND, ...args],
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const docs =
    res.status === 0
      ? parseAllDocuments(res.stdout)
          .map((d) => d.toJS() as Doc | null)
          .filter((d): d is Doc => d !== null)
      : [];
  return { status: res.status, docs, stderr: res.stderr };
}

/** Every STRICT env entry of a service's Deployment (0 or 1 entries expected). */
const strictOf = (docs: Doc[], svc: string): (string | undefined)[] =>
  (
    docs.find((d) => d.kind === 'Deployment' && d.metadata?.name === svc)?.spec?.template?.spec
      ?.containers?.[0]?.env ?? []
  )
    .filter((e) => e.name === STRICT)
    .map((e) => e.value);

const rules = (
  docs: Doc[],
): { alert: string; expr: string; for?: string; labels: { severity: string } }[] =>
  docs.filter((d) => d.kind === 'PrometheusRule').flatMap((d) => d.spec?.groups?.[0]?.rules ?? []);
const alertNames = (docs: Doc[]): string[] => rules(docs).map((r) => r.alert);

describe.skipIf(!runIf)('temporalPayload.strict: one value, three services (#946 step 5)', () => {
  it('is off for all three by default and writes the flag for none of the others', () => {
    const { status, docs, stderr } = helm();
    expect(status, stderr).toBe(0);
    for (const svc of DECODERS) expect(strictOf(docs, svc), svc).toEqual(['false']);
    expect(strictOf(docs, 'policy-guard')).toEqual([]);
    expect(strictOf(docs, 'platform-api')).toEqual([]);
  });

  it('turns all three on, once each, with the single value', () => {
    const { status, docs, stderr } = helm('--set', 'temporalPayload.strict=true');
    expect(status, stderr).toBe(0);
    for (const svc of DECODERS) expect(strictOf(docs, svc), svc).toEqual(['true']);
    expect(strictOf(docs, 'policy-guard')).toEqual([]);
  });

  it('rolls all three back with the same one value', () => {
    const on = helm('--set', 'temporalPayload.strict=true');
    const off = helm('--set', 'temporalPayload.strict=false');
    expect(on.status).toBe(0);
    for (const svc of DECODERS) expect(strictOf(off.docs, svc), svc).toEqual(['false']);
  });

  it('lets a service env entry override the chart value either way', () => {
    const offOne = helm(
      '--set',
      'temporalPayload.strict=true',
      '--set-string',
      `services.agent-worker.env.${STRICT}=false`,
    );
    expect(offOne.status, offOne.stderr).toBe(0);
    expect(strictOf(offOne.docs, 'agent-worker')).toEqual(['false']);
    expect(strictOf(offOne.docs, 'agent-runtime')).toEqual(['true']);
    const onOne = helm('--set-string', `services.task-scheduler.env.${STRICT}=1`);
    expect(onOne.status, onOne.stderr).toBe(0);
    expect(strictOf(onOne.docs, 'task-scheduler')).toEqual(['1']);
    expect(strictOf(onOne.docs, 'agent-runtime')).toEqual(['false']);
  });

  it.each(DECODERS)('refuses the chart value while %s has no TEMPORAL_PAYLOAD_KEY', (svc) => {
    const res = helm(
      '--set',
      'temporalPayload.strict=true',
      '--set',
      `services.${svc}.secretEnv.TEMPORAL_PAYLOAD_KEY=null`,
    );
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(`service ${svc} sets TEMPORAL_PAYLOAD_STRICT to true`);
  });

  it('refuses the chart value when all decoders keep a leftover env false (--reuse-values)', () => {
    // A release installed before step 5 carried these three entries as values; --reuse-values keeps them.
    // A values file, because Helm applies -f before --set: Helm 3 deletes the key on `--set ...=null`, Helm 4 keeps a
    // literal null that the chart treats as unset (both render the same).
    const dir = mkdtempSync(join(tmpdir(), 'legacy-strict-'));
    const file = join(dir, 'legacy.yaml');
    const lines = DECODERS.map((svc) => `  ${svc}:\n    env:\n      ${STRICT}: 'false'`);
    writeFileSync(file, `services:\n${lines.join('\n')}\n`);
    const legacy = ['-f', file];
    const res = helm('--set', 'temporalPayload.strict=true', ...legacy);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(
      'every enabled decoding service (agent-runtime, agent-worker, task-scheduler)',
    );
    expect(res.stderr).toContain(`--set services.<name>.env.${STRICT}=null`);
    expect(res.stderr).toContain('--reset-then-reuse-values');
    // The same entries are harmless while strict is off, and removing them fixes the flip.
    expect(helm(...legacy).status).toBe(0);
    const cleared = DECODERS.flatMap((svc) => ['--set', `services.${svc}.env.${STRICT}=null`]);
    const fixed = helm('--set', 'temporalPayload.strict=true', ...legacy, ...cleared);
    expect(fixed.status, fixed.stderr).toBe(0);
    for (const svc of DECODERS) expect(strictOf(fixed.docs, svc), svc).toEqual(['true']);
  });

  it('treats a null per-service entry as unset (Helm 4 keeps the literal null, Helm 3 deletes the key)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'null-strict-'));
    const file = join(dir, 'null.yaml');
    writeFileSync(file, `services:\n  agent-worker:\n    env:\n      ${STRICT}: null\n`);
    // Through a values file, so the null reaches the chart whichever Helm deletes it on --set.
    const on = helm('--set', 'temporalPayload.strict=true', '-f', file);
    expect(on.status, on.stderr).toBe(0);
    for (const svc of DECODERS) expect(strictOf(on.docs, svc), svc).toEqual(['true']);
    const off = helm('-f', file);
    expect(off.status, off.stderr).toBe(0);
    for (const svc of DECODERS) expect(strictOf(off.docs, svc), svc).toEqual(['false']);
  });

  it('allows a staged flip: one decoder keeps its false entry, the others follow the value', () => {
    const res = helm(
      '--set',
      'temporalPayload.strict=true',
      '--set-string',
      `services.agent-worker.env.${STRICT}=false`,
    );
    expect(res.status, res.stderr).toBe(0);
    expect(strictOf(res.docs, 'agent-worker')).toEqual(['false']);
    // Disabled services do not count: with the other two off, the pinned decoder is the only enabled one.
    const lone = helm(
      '--set',
      'temporalPayload.strict=true',
      '--set',
      'services.agent-runtime.enabled=false',
      '--set',
      'services.task-scheduler.enabled=false',
      '--set-string',
      `services.agent-worker.env.${STRICT}=false`,
    );
    expect(lone.status).not.toBe(0);
    expect(lone.stderr).toContain('every enabled decoding service (agent-worker)');
  });

  it('refuses the chart value while policy-guard has no key (approvals would never resolve)', () => {
    const res = helm(
      '--set',
      'temporalPayload.strict=true',
      '--set',
      'services.policy-guard.secretEnv.TEMPORAL_PAYLOAD_KEY=null',
    );
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('policy-guard has no TEMPORAL_PAYLOAD_KEY');
  });

  it('does not require a key on a disabled service', () => {
    const res = helm(
      '--set',
      'temporalPayload.strict=true',
      '--set',
      'services.agent-worker.enabled=false',
      '--set',
      'services.agent-worker.secretEnv.TEMPORAL_PAYLOAD_KEY=null',
    );
    expect(res.status, res.stderr).toBe(0);
  });

  it('rejects a non-boolean value and unknown keys through the schema', () => {
    expect(helm('--set-string', 'temporalPayload.strict=yes').status).not.toBe(0);
    expect(helm('--set', 'temporalPayload.bogus=1').status).not.toBe(0);
    expect(helm('--set', 'temporalPayload.alerts.bogus=1').status).not.toBe(0);
  });
});

describe.skipIf(!runIf)('PrometheusRule for the strict rollout (#946 step 5)', () => {
  const alerts = ['--set', 'temporalPayload.alerts.enabled=true'];

  it('renders nothing by default', () => {
    expect(helm().docs.filter((d) => d.kind === 'PrometheusRule')).toEqual([]);
    expect(
      helm('--set', 'temporalPayload.strict=true').docs.filter((d) => d.kind === 'PrometheusRule'),
    ).toEqual([]);
  });

  it('with strict off, warns on plaintext decoded and does not page', () => {
    const { status, docs, stderr } = helm(...alerts);
    expect(status, stderr).toBe(0);
    expect(alertNames(docs)).toEqual(['TemporalPayloadPlaintextDecoded']);
    const [rule] = rules(docs);
    expect(rule?.expr).toBe(
      'sum by (service) (increase(temporal_payload_plaintext_decoded_total{}[10m])) > 0',
    );
    expect(rule?.labels.severity).toBe('warning');
  });

  it('with strict on, pages on failing workflow tasks and drops the plaintext rule', () => {
    const { status, docs, stderr } = helm(...alerts, '--set', 'temporalPayload.strict=true');
    expect(status, stderr).toBe(0);
    expect(alertNames(docs)).toEqual(['TemporalPayloadRefused']);
    const [rule] = rules(docs);
    expect(rule?.expr).toBe(
      'sum by (task_queue) (rate(temporal_workflow_task_execution_failed_total{}[5m])) > 0',
    );
    expect(rule?.for).toBe('5m');
    expect(rule?.labels.severity).toBe('critical');
  });

  it('with one service strict by override, has both rules', () => {
    const { status, docs, stderr } = helm(
      ...alerts,
      '--set-string',
      `services.agent-runtime.env.${STRICT}=true`,
    );
    expect(status, stderr).toBe(0);
    expect(alertNames(docs).sort()).toEqual([
      'TemporalPayloadPlaintextDecoded',
      'TemporalPayloadRefused',
    ]);
  });

  it('follows the selector, window, for, metric names and extra labels values', () => {
    const { status, docs, stderr } = helm(
      ...alerts,
      '--set',
      'temporalPayload.strict=true',
      '--set-string',
      'temporalPayload.alerts.selector=namespace="magnet"',
      '--set-string',
      'temporalPayload.alerts.refusalFor=2m',
      '--set-string',
      'temporalPayload.alerts.metrics.workflowTaskFailed=my_failed_total',
      '--set-string',
      'temporalPayload.alerts.labels.release=prom',
    );
    expect(status, stderr).toBe(0);
    const [rule] = rules(docs);
    expect(rule?.expr).toBe(
      'sum by (task_queue) (rate(my_failed_total{namespace="magnet"}[5m])) > 0',
    );
    expect(rule?.for).toBe('2m');
    const rule2 = docs.find((d) => d.kind === 'PrometheusRule');
    expect(rule2?.metadata?.labels?.['release']).toBe('prom');
    expect(rule2?.metadata?.labels?.['app.kubernetes.io/part-of']).toBe('magnet');
    const plain = helm(
      ...alerts,
      '--set-string',
      'temporalPayload.alerts.plaintextWindow=1h',
      '--set-string',
      'temporalPayload.alerts.metrics.plaintextDecoded=my_plain_total',
    );
    expect(rules(plain.docs)[0]?.expr).toBe(
      'sum by (service) (increase(my_plain_total{}[1h])) > 0',
    );
  });

  it('keeps the Alertmanager template placeholders literal and documents the rollback', () => {
    const { docs } = helm(...alerts, '--set', 'temporalPayload.strict=true');
    const text = JSON.stringify(docs.find((d) => d.kind === 'PrometheusRule'));
    expect(text).toContain('{{ $labels.task_queue }}');
    expect(text).toContain('temporalPayload.strict=false');
    expect(text).toContain('payload is not encrypted (TEMPORAL_PAYLOAD_STRICT)');
    expect(text).toContain('unknown encryption-key-id');
  });

  it('renders no rule when none of the three services is enabled', () => {
    const { status, docs } = helm(
      ...alerts,
      '--set',
      'services.agent-runtime.enabled=false',
      '--set',
      'services.agent-worker.enabled=false',
      '--set',
      'services.task-scheduler.enabled=false',
    );
    expect(status).toBe(0);
    expect(alertNames(docs)).toEqual([]);
  });

  it.each([
    ['selector', 'namespace="a"}) or vector(1) #'],
    ['plaintextWindow', '10m] or vector(1)'],
    ['metrics.plaintextDecoded', 'x{a="b"}'],
  ])('rejects an injected PromQL fragment in %s', (key, value) => {
    const res = helm(...alerts, '--set-string', `temporalPayload.alerts.${key}=${value}`);
    expect(res.status).not.toBe(0);
  });
});
