import { useRef, useState } from 'react';
import type { SharedFile } from '@magnet/api-contract';
import { isUnauthorized } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { FAILURE_REASONS, partial, progress } from './manageText';
import { runDeletes, type DeleteOutcome } from './runDeletes';

export interface BatchDeleteProps {
  api: Pick<SharedFilesApi, 'batchDeleteSharedFiles'>;
  onUnauthorized: () => void;
  onFailed: () => void;
  onDone: (deleted: number) => void;
}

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

function FailureList({ outcome }: { outcome: DeleteOutcome }) {
  return (
    <ul className="files-failures" aria-label="Not deleted">
      {outcome.failures.map(({ path, reason }) => (
        <li key={path}>{`${path}: ${FAILURE_REASONS[reason]}`}</li>
      ))}
    </ul>
  );
}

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
