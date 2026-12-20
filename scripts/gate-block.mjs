export const MARKER_START = '<!-- magnet-gate:start -->';
export const MARKER_END = '<!-- magnet-gate:end -->';
const FAIL_EXIT = 1;
const HEX_SHA = '[0-9a-f]{40}';

export const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();

export function affectedText(affected) {
  const reason = oneLine(affected.reason);
  if (affected.full) return `full (${reason})`;
  const list = (names) => (names.length > 0 ? names.join(', ') : 'none');
  return `pnpm ${list(affected.pnpm)}; cargo ${list(affected.cargo)}; integration ${affected.integration ? 'yes' : 'no'} (${reason})`;
}

export function blockData(result) {
  const steps = result.steps.map((s) => {
    const step = { name: s.name, status: s.status };
    if (s.status === 'failed') step.exitCode = s.exitCode ?? FAIL_EXIT;
    if ((s.status === 'failed' || s.status === 'skipped') && s.reason)
      step.reason = oneLine(s.reason);
    return step;
  });
  const ok = steps.every((s) => s.status === 'passed' || s.status === 'skipped');
  return {
    ...(result.affected ? { affected: affectedText(result.affected) } : {}),
    sha: result.sha,
    verdict: ok ? 'PASS' : 'FAIL',
    finishedAt: result.finishedAt,
    dirty: Boolean(result.dirty),
    steps,
    tests: structuredClone(result.tests),
  };
}

function stepLine(s) {
  let note = '';
  if (s.status === 'failed') note = ` (exit ${s.exitCode}${s.reason ? `; ${s.reason}` : ''})`;
  else if (s.status === 'skipped' && s.reason) note = ` (${s.reason})`;
  return `  - \`${s.name}\`: ${s.status}${note}`;
}

export function renderBlock(result) {
  const data = blockData(result);
  const deploy = data.steps.find((s) => s.name === 'deploy:check');
  const deployText =
    deploy?.status === 'skipped'
      ? `skipped (${deploy.reason ?? 'no reason'})`
      : deploy?.status === 'passed'
        ? 'ran'
        : (deploy?.status ?? 'not_run');
  const { unit, integration, cargo } = data.tests;
  return [
    MARKER_START,
    `Gate \`${data.sha}\`: **${data.verdict}**`,
    `- finished: ${data.finishedAt}`,
    `- dirty: ${data.dirty}`,
    `- deploy:check: ${deployText}`,
    ...(data.affected ? [`- affected: ${data.affected}`] : []),
    '- steps:',
    ...data.steps.map(stepLine),
    '- tests:',
    `  - unit: passed ${unit.passed}, skipped ${unit.skipped}, failed ${unit.failed}`,
    `  - integration: passed ${integration.passed}, skipped ${integration.skipped}, failed ${integration.failed}`,
    `  - cargo: passed ${cargo.passed}, ignored ${cargo.ignored}, failed ${cargo.failed}`,
    MARKER_END,
  ].join('\n');
}

function parseStep(line) {
  const m = /^ {2}- `([^`]+)`: (passed|failed|skipped|not_run)(?: \((.*)\))?$/.exec(line);
  if (!m) return undefined;
  const step = { name: m[1], status: m[2] };
  if (m[2] === 'failed') {
    const f = /^exit (\d+)(?:; (.*))?$/.exec(m[3] ?? '');
    if (!f) return undefined;
    step.exitCode = Number(f[1]);
    if (f[2]) step.reason = f[2];
  } else if (m[2] === 'skipped' && m[3]) step.reason = m[3];
  else if (m[3] !== undefined) return undefined;
  return step;
}

function parseTests(line) {
  const m =
    /^ {2}- (unit|integration|cargo): passed (\d+), (skipped|ignored) (\d+), failed (\d+)$/.exec(
      line,
    );
  if (!m || (m[1] === 'cargo') !== (m[3] === 'ignored')) return undefined;
  return [m[1], { passed: Number(m[2]), [m[3]]: Number(m[4]), failed: Number(m[5]) }];
}

export function parseBlock(text) {
  const start = text.indexOf(MARKER_START);
  const end = start < 0 ? -1 : text.indexOf(MARKER_END, start);
  if (start < 0) return null;
  if (end < 0) throw new Error('MALFORMED');
  const lines = text
    .slice(start + MARKER_START.length, end)
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '');
  if (lines.length === 0) return null;
  const head = new RegExp(`^Gate \`(${HEX_SHA})\`: \\*\\*(PASS|FAIL)\\*\\*$`).exec(lines[0]);
  const data = { sha: head?.[1], verdict: head?.[2], steps: [], tests: {} };
  let section = '';
  for (const line of lines.slice(1)) {
    const top = /^- (finished|dirty|deploy:check|affected|steps|tests):\s*(.*)$/.exec(line);
    if (top) {
      section = top[1];
      if (section === 'affected' && top[2]) data.affected = top[2];
      if (section === 'finished') data.finishedAt = top[2];
      if (section === 'dirty')
        data.dirty = top[2] === 'true' ? true : top[2] === 'false' ? false : undefined;
    } else if (section === 'steps') data.steps.push(parseStep(line));
    else if (section === 'tests') {
      const t = parseTests(line);
      if (t) data.tests[t[0]] = t[1];
      else data.tests.bad = true;
    } else data.bad = true;
  }
  const valid =
    head &&
    !data.bad &&
    !data.tests.bad &&
    data.finishedAt &&
    typeof data.dirty === 'boolean' &&
    data.steps.length > 0 &&
    data.steps.every(Boolean) &&
    ['unit', 'integration', 'cargo'].every((k) => data.tests[k]);
  if (!valid) throw new Error('MALFORMED');
  return data;
}

export function spliceBlock(body, block) {
  const start = body.indexOf(MARKER_START);
  const end = start < 0 ? -1 : body.indexOf(MARKER_END, start);
  if (start >= 0 && end >= 0)
    return body.slice(0, start) + block + body.slice(end + MARKER_END.length);
  const base = body.replace(/\s+$/, '');
  return base ? `${base}\n\n${block}\n` : `${block}\n`;
}
