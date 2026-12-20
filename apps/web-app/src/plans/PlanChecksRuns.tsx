import type { VerifyResultView, VerifyRunView } from '@magnet/api-contract/plan-view';

export const OUTPUT_LABEL = 'Output (from the repository, not from magnet)';
export const NOT_RUN_TEXT = 'not run: its script changed or could not be read';
const COMMIT_CHARS = 12;

function resultWords(result: VerifyResultView): string {
  if (result.script_changed) return NOT_RUN_TEXT;
  if (!result.ran) return 'not run';
  if (result.timed_out) return 'timed out';
  if (result.flaky) return 'flaky';
  if (result.exit_code === 0) return 'passed';
  return result.exit_code === null ? 'failed' : `failed (exit ${result.exit_code})`;
}

function ResultItem({ result }: { result: VerifyResultView }) {
  return (
    <li>
      <p className="plan-text">{`${result.check_id}: ${resultWords(result)}`}</p>
      {result.output_tail && (
        <details>
          <summary>{`Output of ${result.check_id}, attempt ${result.attempt}`}</summary>
          <p className="plan-label">{OUTPUT_LABEL}</p>
          <pre className="plan-script">{result.output_tail}</pre>
        </details>
      )}
    </li>
  );
}

function RunItem({ run }: { run: VerifyRunView }) {
  const head = [run.kind, run.scope, run.commit_sha?.slice(0, COMMIT_CHARS), run.state];
  return (
    <li className="plan-item" aria-label={`Run ${run.id}`}>
      <p className="plan-item-head">{head.filter(Boolean).join(' · ')}</p>
      {run.error && <p className="plan-text">{run.error}</p>}
      <ul className="plan-items">
        {run.results.map((result) => (
          <ResultItem key={`${result.check_id}-${result.attempt}`} result={result} />
        ))}
      </ul>
    </li>
  );
}

export function PlanChecksRuns({ runs }: { runs: VerifyRunView[] }) {
  if (runs.length === 0) return null;
  return (
    <section className="plan-section" aria-label="Recent runs">
      <h4>Recent runs</h4>
      <ul className="plan-items">
        {runs.map((run) => (
          <RunItem key={run.id} run={run} />
        ))}
      </ul>
    </section>
  );
}
