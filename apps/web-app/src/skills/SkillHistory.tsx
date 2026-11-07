import type { SkillVersion, SkillVersionOrigin } from '@magnet/api-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../agentsPage/ConfirmDialog';
import { ApiError } from '../api';
import type { SkillHistoryApi } from './skillsApi';

/** Shown when the versions cannot be loaded. */
export const HISTORY_LOAD_FAILED = 'Could not load the history.';
const RESTORE_FAILED = 'Could not restore this version. Try again.';
const ORIGIN_LABELS: Record<SkillVersionOrigin, string> = {
  user: 'You',
  agent_proposal: 'Agent proposal',
  rollback: 'Restored',
  reset: 'Reset',
};

/** Props of SkillHistory. */
export interface SkillHistoryProps {
  skillKey: string;
  name: string;
  api: SkillHistoryApi;
  onUnauthorized: () => void;
  /** Called after a version was restored, so the caller reloads the skill. */
  onRestored: () => void;
  onClose: () => void;
}

type Phase = 'loading' | 'ready' | 'error';

interface Loaded {
  setPhase: (phase: Phase) => void;
  setVersions: (list: SkillVersion[]) => void;
  /** False once the history is unmounted. */
  live: { current: boolean };
}

/** Fetches the versions into `into`; an expired session goes to `onUnauthorized`. */
function fetchVersions(props: SkillHistoryProps, into: Loaded): void {
  const { setPhase, setVersions, live } = into;
  props.api.versions(props.skillKey).then(
    (list) => {
      if (!live.current) return;
      setVersions(list);
      setPhase('ready');
    },
    (error: unknown) => {
      if (error instanceof ApiError && error.code === 'unauthorized') props.onUnauthorized();
      else if (live.current) setPhase('error');
    },
  );
}

/** Loads the versions of a skill; `reload` fetches them again. */
function useVersions(props: SkillHistoryProps) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [versions, setVersions] = useState<SkillVersion[]>([]);
  const latest = useRef(props);
  latest.current = props;
  const live = useRef(true);
  const reload = useCallback(
    () => fetchVersions(latest.current, { setPhase, setVersions, live }),
    [],
  );
  useEffect(() => {
    live.current = true;
    reload();
    return () => {
      live.current = false;
    };
  }, [reload]);
  const retry = (): void => {
    setPhase('loading');
    reload();
  };
  return { phase, versions, reload, retry };
}

function VersionText({ version }: { version: SkillVersion }) {
  return (
    <div className="system-description">
      <p>{version.name}</p>
      <p>{version.description}</p>
      <textarea
        readOnly
        rows={8}
        className="field-input"
        aria-label={`Instructions of version ${String(version.version)}`}
        value={version.instructions}
      />
    </div>
  );
}

interface RowProps {
  version: SkillVersion;
  isHead: boolean;
  open: boolean;
  onView: () => void;
  onRestore: () => void;
}

function RestoreButton({ version, onRestore }: Pick<RowProps, 'version' | 'onRestore'>) {
  return (
    <button
      type="button"
      className="button button-sm"
      aria-label={`Restore version ${String(version.version)}`}
      onClick={onRestore}
    >
      Restore
    </button>
  );
}

/** View and Restore buttons of one row; the newest version cannot be restored. */
function RowButtons({ version, isHead, open, onView, onRestore }: RowProps) {
  return (
    <>
      <button
        type="button"
        className="button button-sm"
        aria-expanded={open}
        aria-label={`View version ${String(version.version)}`}
        onClick={onView}
      >
        {open ? 'Hide' : 'View'}
      </button>
      {!isHead && <RestoreButton version={version} onRestore={onRestore} />}
    </>
  );
}

function VersionRow(props: RowProps) {
  const { version, open } = props;
  return (
    <li>
      <div className="app-actions">
        <strong>Version {String(version.version)}</strong>
        <span>{ORIGIN_LABELS[version.origin]}</span>
        <time dateTime={version.created_at}>{new Date(version.created_at).toLocaleString()}</time>
        <RowButtons {...props} />
      </div>
      {open && <VersionText version={version} />}
    </li>
  );
}

interface RestoreProps {
  history: SkillHistoryProps;
  version: number;
  reload: () => void;
  onClose: () => void;
}

/** Confirmation of restoring one version; on success the caller reloads the skill and history. */
function RestoreDialog({ history, version, reload, onClose }: RestoreProps) {
  return (
    <ConfirmDialog
      title="Restore version"
      message={`Restore version ${String(version)} of ${history.name}? Its texts become the current ones, saved as a new version.`}
      confirmLabel="Restore"
      confirm={() => history.api.rollback(history.skillKey, version)}
      failedText={RESTORE_FAILED}
      onUnauthorized={history.onUnauthorized}
      onClose={onClose}
      onDone={() => {
        onClose();
        history.onRestored();
        reload();
      }}
    />
  );
}

type VersionsProps = ReturnType<typeof useVersions> & { props: SkillHistoryProps };

function VersionList({
  versions,
  onRestore,
}: {
  versions: SkillVersion[];
  onRestore: (n: number) => void;
}) {
  const [viewing, setViewing] = useState<number | null>(null);
  return (
    <ol className="agents-page-list">
      {versions.map((v, i) => (
        <VersionRow
          key={v.version}
          version={v}
          isHead={i === 0}
          open={viewing === v.version}
          onView={() => setViewing(viewing === v.version ? null : v.version)}
          onRestore={() => onRestore(v.version)}
        />
      ))}
    </ol>
  );
}

function Versions({ props, versions, reload }: VersionsProps) {
  const [restoring, setRestoring] = useState<number | null>(null);
  return (
    <>
      <VersionList versions={versions} onRestore={setRestoring} />
      {restoring !== null && (
        <RestoreDialog
          history={props}
          version={restoring}
          reload={reload}
          onClose={() => setRestoring(null)}
        />
      )}
    </>
  );
}

/**
 * Inline history of one skill: its saved versions, newest first, each viewable, and Restore on
 * every older one after a confirmation.
 * @param props - the skill, the client and the callbacks.
 * @returns the history.
 */
export function SkillHistory(props: SkillHistoryProps) {
  const state = useVersions(props);
  return (
    <section className="agents-page-section" aria-label={`History of ${props.name}`}>
      <div className="app-actions">
        <h4 className="system-card-title">History</h4>
        <button type="button" className="button button-sm" onClick={props.onClose}>
          Close history
        </button>
      </div>
      {state.phase === 'loading' && <p role="status">Loading the history…</p>}
      {state.phase === 'error' && (
        <div className="files-error" role="alert">
          <p>{HISTORY_LOAD_FAILED}</p>
          <button type="button" className="button button-sm" onClick={state.retry}>
            Try again
          </button>
        </div>
      )}
      {state.phase === 'ready' && <Versions {...state} props={props} />}
    </section>
  );
}
