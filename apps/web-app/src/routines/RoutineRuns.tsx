import { useEffect } from 'react';
import type { RoutineJson, RoutineRunJson, RoutinesApi } from '../routinesApi';
import { formatNextFire } from './scheduleText';
import { useRoutineRuns, type RunsModel } from './useRoutineRuns';

/** Props of RoutineRuns. */
export interface RoutineRunsProps {
  api: Pick<RoutinesApi, 'listRoutineRuns'>;
  routine: Pick<RoutineJson, 'id' | 'timezone'>;
  onUnauthorized: () => void;
  /** Opens a run's conversation; without it the run links to `?thread=<id>`. */
  onOpenThread?: (threadId: string) => void;
  /** Changes when the history should be fetched again, for example after the routine fired. */
  runsKey?: number;
  /** Called with the runs shown, so the owner can tell which tasks belong to this routine. */
  onLoaded?: (runs: readonly RoutineRunJson[]) => void;
}

const SKIPPED: Record<string, string> = {
  overlap: 'Skipped: previous run still going',
  cap_routine: 'Skipped: run limit reached',
  cap_user: 'Skipped: run limit reached',
};

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function statusText(run: RoutineRunJson): string {
  if (run.skipped) return SKIPPED[run.reason ?? ''] ?? 'Skipped';
  return run.status ? capitalise(run.status) : 'Started';
}

function ThreadLink({ threadId, open }: { threadId: string; open?: (id: string) => void }) {
  if (open) {
    return (
      <button type="button" className="routine-link" onClick={() => open(threadId)}>
        Open conversation
      </button>
    );
  }
  return (
    <a className="routine-link" href={`?thread=${encodeURIComponent(threadId)}`}>
      Open conversation
    </a>
  );
}

interface RunItemProps {
  run: RoutineRunJson;
  timezone: string;
  onOpenThread?: (threadId: string) => void;
}

function RunItem({ run, timezone, onOpenThread }: RunItemProps) {
  return (
    <li className="routine-run" data-skipped={run.skipped}>
      <time dateTime={run.started_at}>{formatNextFire(run.started_at, timezone)}</time>
      <span className="routine-run-status">{statusText(run)}</span>
      {run.thread_id && <ThreadLink threadId={run.thread_id} open={onOpenThread} />}
    </li>
  );
}

function RunsError({ retry, busy }: { retry: () => void; busy: boolean }) {
  return (
    <div>
      <p className="field-error" role="alert">
        Couldn&apos;t load runs.
      </p>
      <button type="button" className="button button-sm" disabled={busy} onClick={retry}>
        Retry
      </button>
    </div>
  );
}

function RunsFooter({ model }: { model: RunsModel }) {
  const { phase, nextAfter, loadingMore, more, retry } = model;
  return (
    <>
      {phase === 'error' && <RunsError retry={retry} busy={loadingMore} />}
      {phase === 'ready' && nextAfter && (
        <button type="button" className="button button-sm" disabled={loadingMore} onClick={more}>
          Show more
        </button>
      )}
    </>
  );
}

/**
 * Run history of one routine, fetched when first mounted.
 * @param props - backend, the routine, handlers and the key that triggers a reload.
 * @returns the run list.
 */
export function RoutineRuns(props: RoutineRunsProps) {
  const { api, routine, onUnauthorized, onOpenThread, runsKey, onLoaded } = props;
  const model = useRoutineRuns(api, routine.id, onUnauthorized, runsKey);
  const { phase, runs } = model;
  useEffect(() => onLoaded?.(runs), [runs, onLoaded]);
  if (phase === 'loading' && runs.length === 0) {
    return (
      <p className="settings-help" aria-busy="true">
        Loading runs…
      </p>
    );
  }
  return (
    <div className="routine-runs">
      {phase === 'ready' && runs.length === 0 && <p className="settings-help">No runs yet.</p>}
      <RunList runs={runs} timezone={routine.timezone} onOpenThread={onOpenThread} />
      <RunsFooter model={model} />
    </div>
  );
}

function RunList({
  runs,
  timezone,
  onOpenThread,
}: Pick<RoutineRunsProps, 'onOpenThread'> & { runs: RunsModel['runs']; timezone: string }) {
  return (
    <ul className="routine-run-list">
      {runs.map((run, index) => (
        <RunItem
          key={`${run.started_at}-${index}`}
          run={run}
          timezone={timezone}
          onOpenThread={onOpenThread}
        />
      ))}
    </ul>
  );
}
