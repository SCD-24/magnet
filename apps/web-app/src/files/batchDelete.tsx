import { useRef, useState } from 'react';
import type { SharedFile } from '@magnet/api-contract';
import { isUnauthorized } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { FAILURE_REASONS, partial, progress } from './manageText';
import { runDeletes, type DeleteOutcome } from './runDeletes';

/** Inputs of {@link useBatchDelete}. */
export interface BatchDeleteProps {
  api: Pick<SharedFilesApi, 'batchDeleteSharedFiles'>;
  onUnauthorized: () => void;
  /** Called after a failed delete so the list can refresh. */
  onFailed: () => void;
  /** Called with the number of files deleted when every file went. */
  onDone: (deleted: number) => void;
}

/**
 * Busy flag, progress, the outcome of a run with failures, and the submit handler of a batched
 * delete of `targets`.
 * @param props - the client and callbacks.
 * @param targets - the files to delete.
 * @returns the state and `submit`.
 */
export function useBatchDelete(props: BatchDeleteProps, targets: readonly SharedFile[]) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(0);
  const [outcome, setOutcome] = useState<DeleteOutcome | null>(null);
  const sending = useRef(false);
  const submit = (): void => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    void runDeletes(props.api, targets, setDone).then((result) => {
      setBusy(false);
      if (result.failures.length === 0) return props.onDone(result.deleted);
      setOutcome(result);
      if (isUnauthorized(result.requestError)) return props.onUnauthorized();
      props.onFailed();
    });
  };
  return { busy, done, outcome, failed: outcome !== null, submit };
}

/** One line per file that was not deleted, with the reason. */
function FailureList({ outcome }: { outcome: DeleteOutcome }) {
  return (
    <ul className="files-failures" aria-label="Not deleted">
      {outcome.failures.map(({ path, reason }) => (
        <li key={path}>{`${path}: ${FAILURE_REASONS[reason]}`}</li>
      ))}
    </ul>
  );
}

/**
 * The polite progress line, the alert summing up a partial delete, and the files left behind.
 * @param props - the state of {@link useBatchDelete} and the number of files to delete.
 * @returns the lines.
 */
export function BatchDeleteStatus(props: {
  state: ReturnType<typeof useBatchDelete>;
  total: number;
}) {
  const { busy, done, outcome } = props.state;
  return (
    <>
      <p aria-live="polite" className="settings-help">
        {busy ? progress(done, props.total) : ''}
      </p>
      <p role="alert" className="field-error">
        {outcome ? partial(outcome.deleted, outcome.failures.length) : ''}
      </p>
      {outcome && <FailureList outcome={outcome} />}
    </>
  );
}
