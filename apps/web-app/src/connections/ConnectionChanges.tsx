import type {
  ConnectionChange,
  ConnectionChangesResponse,
  ConnectionItem,
} from '@magnet/api-contract';
import type { ToolRisk } from '@magnet/api-contract/tool-catalog';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { ApiError } from '../api';
import type { ConnectionsApi } from './connectionsApi';
import { Description, RiskPicker, STRICTEST_RISK } from './ToolReviewList';

const CANCEL_ID = 'connection-changes-cancel';
const LOAD_FAILED = 'Could not load the changes. Close this and try again.';
const APPROVE_FAILED = 'Could not approve the changes. Try again.';

const KIND_LABELS: Record<ConnectionChange['kind'], string> = {
  schema_changed: 'Input schema changed',
  description_changed: 'Description changed',
  new: 'New tool',
  removed: 'Removed tool',
};

/** Short user-facing text per approve error code; the server's own text is never shown. */
const APPROVE_ERROR_TEXT: Record<string, string> = {
  schema_changed_since_review:
    'This server changed again while you were reviewing. Close this and open the review again.',
  listed_connection_not_reviewable: 'The tools of a listed app are not reviewed.',
  not_found: 'That connection was not found.',
};

/** Whether the connection has changes or paused tools that wait for the user. */
export function needsAttention(item: ConnectionItem): boolean {
  return item.pending_changes > 0 || item.paused_tools > 0;
}

/** Whether the review action applies: a custom connection with pending changes. Listed apps are never reviewed. */
export function canReview(item: ConnectionItem): boolean {
  return item.auth_kind !== 'oauth' && item.mcp_server_id !== null && item.pending_changes > 0;
}

/** The attention badge of a connection row: how many tools changed and how many are paused. */
function ChangesBadge({ item }: { item: ConnectionItem }) {
  if (!needsAttention(item)) return null;
  const text = `Needs review: ${String(item.pending_changes)} changed, ${String(item.paused_tools)} paused`;
  return <p className="field-error">{text}</p>;
}

/** Badge and review button of a connection row; nothing when it needs no attention. */
export function ChangesNotice(props: {
  item: ConnectionItem;
  onReview: (item: ConnectionItem) => void;
}) {
  return (
    <>
      <ChangesBadge item={props.item} />
      <ReviewButton {...props} />
    </>
  );
}

/** The Review changes button of a connection row; nothing when the connection cannot be reviewed. */
function ReviewButton(props: { item: ConnectionItem; onReview: (item: ConnectionItem) => void }) {
  const { item, onReview } = props;
  if (!canReview(item)) return null;
  return (
    <button
      type="button"
      className="button button-sm"
      aria-label={`Review changes for ${item.name}`}
      onClick={() => onReview(item)}
    >
      Review changes
    </button>
  );
}

/** The tools that get a risk class on approval: every pending tool except a removed one. */
function classifiable(changes: ConnectionChange[]): ConnectionChange[] {
  return changes.filter((change) => change.kind !== 'removed');
}

/**
 * The starting risk class of each classifiable changed tool: always the strictest.
 * @param changes - the pending changes.
 * @returns the risk class by tool name.
 */
export function strictestChangeClasses(changes: ConnectionChange[]): Record<string, ToolRisk> {
  return Object.fromEntries(classifiable(changes).map((change) => [change.name, STRICTEST_RISK]));
}

/** The text to show for a failed approve, from its error code only. */
function approveErrorText(error: unknown): string {
  const code = error instanceof ApiError ? error.reason || error.code : '';
  return Object.hasOwn(APPROVE_ERROR_TEXT, code)
    ? (APPROVE_ERROR_TEXT[code] ?? APPROVE_FAILED)
    : APPROVE_FAILED;
}

type Load =
  { phase: 'loading' } | { phase: 'error' } | { phase: 'ready'; data: ConnectionChangesResponse };

/** Props of ConnectionChangesDialog. */
export interface ConnectionChangesProps {
  item: ConnectionItem;
  api: Pick<ConnectionsApi, 'getConnectionChanges' | 'approveConnectionChanges'>;
  onUnauthorized: () => void;
  onClose: () => void;
  /** Called after the server accepted the approval. */
  onApproved: () => void;
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'unauthorized';
}

/** Loads the pending change on mount and holds the chosen classes. */
function useChangesLoad({ item, api, onUnauthorized }: ConnectionChangesProps) {
  const [load, setLoad] = useState<Load>({ phase: 'loading' });
  const [classes, setClasses] = useState<Record<string, ToolRisk>>({});
  const expired = useRef(onUnauthorized);
  expired.current = onUnauthorized;
  useEffect(() => {
    let live = true;
    api.getConnectionChanges(item.id).then(
      (data) => {
        if (!live) return;
        setClasses(strictestChangeClasses(data.changes));
        setLoad({ phase: 'ready', data });
      },
      (error: unknown) => {
        if (!live) return;
        if (isUnauthorized(error)) expired.current();
        else setLoad({ phase: 'error' });
      },
    );
    return () => {
      live = false;
    };
  }, [api, item.id]);
  return { load, classes, setClasses };
}

/** The approve submit: sends the reviewed hash and classes once at a time. */
function useApprove(
  props: ConnectionChangesProps,
  data: ConnectionChangesResponse | null,
  classes: Record<string, ToolRisk>,
) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);
  const fail = (e: unknown): void => {
    sending.current = false;
    setBusy(false);
    if (isUnauthorized(e)) props.onUnauthorized();
    else setError(approveErrorText(e));
  };
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (sending.current || data === null) return;
    sending.current = true;
    setBusy(true);
    setError('');
    const body = { expected_schema_hash: data.schema_hash, risk_classes: classes };
    props.api.approveConnectionChanges(props.item.id, body).then(props.onApproved, fail);
  };
  return { busy, error, submit };
}

/** The labelled old and new texts that describe one change. */
function textsOf(change: ConnectionChange): { label: string; text: string }[] {
  if (change.kind === 'schema_changed') {
    return [
      { label: 'Old schema hash', text: change.old_schema_hash },
      { label: 'New schema hash', text: change.new_schema_hash },
    ];
  }
  const texts = [
    { label: 'Old description', text: change.old_description },
    { label: 'New description', text: change.new_description },
  ];
  return texts.filter((entry) => entry.text !== '');
}

function ChangeTexts({ change }: { change: ConnectionChange }) {
  return (
    <>
      {textsOf(change).map(({ label, text }) => (
        <div key={label}>
          <p className="settings-help">{label}</p>
          <Description text={text} />
        </div>
      ))}
    </>
  );
}

interface ChangeItemProps {
  change: ConnectionChange;
  index: number;
  risk: ToolRisk | undefined;
  disabled: boolean;
  onChange: (name: string, risk: ToolRisk) => void;
}

function ChangeHeading({ change, id }: { change: ConnectionChange; id: string }) {
  return (
    <>
      <h3 id={id} className="system-card-title">
        {change.name}
      </h3>
      <p className="system-description">
        {KIND_LABELS[change.kind]}
        {change.paused && ' (paused until you approve)'}
      </p>
    </>
  );
}

function ChangeItem({ change, index, risk, disabled, onChange }: ChangeItemProps) {
  const headingId = `change-tool-${String(index)}`;
  return (
    <li>
      <section className="system-card" aria-labelledby={headingId}>
        <ChangeHeading change={change} id={headingId} />
        <ChangeTexts change={change} />
        {risk && (
          <RiskPicker
            id={`change-risk-${String(index)}`}
            name={change.name}
            value={risk}
            disabled={disabled}
            onChange={(next) => onChange(change.name, next)}
          />
        )}
      </section>
    </li>
  );
}

function FormActions({ busy, onClose }: { busy: boolean; onClose: () => void }) {
  return (
    <div className="new-agent-actions">
      <button id={CANCEL_ID} type="button" className="button" disabled={busy} onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="button button-primary" disabled={busy}>
        {busy ? 'Approving…' : 'Approve changes'}
      </button>
    </div>
  );
}

interface ChangeFormProps {
  data: ConnectionChangesResponse;
  classes: Record<string, ToolRisk>;
  setClasses: (update: (all: Record<string, ToolRisk>) => Record<string, ToolRisk>) => void;
  approve: ReturnType<typeof useApprove>;
  onClose: () => void;
}

function ChangeForm({ data, classes, setClasses, approve, onClose }: ChangeFormProps) {
  const { busy, error, submit } = approve;
  const choose = (name: string, risk: ToolRisk): void =>
    setClasses((all) => ({ ...all, [name]: risk }));
  if (data.schema_hash === '')
    return <p className="settings-help">Nothing is waiting for review.</p>;
  return (
    <form className="new-agent" onSubmit={submit} aria-busy={busy}>
      <ul className="connector-review" aria-label="Changed tools">
        {data.changes.map((change, index) => (
          <ChangeItem
            key={change.name}
            {...{ change, index, disabled: busy, onChange: choose }}
            risk={classes[change.name]}
          />
        ))}
      </ul>
      <p role="alert" className="field-error">
        {error}
      </p>
      <FormActions busy={busy} onClose={onClose} />
    </form>
  );
}

interface DialogBodyProps extends Omit<ChangeFormProps, 'data'> {
  load: Load;
}

function DialogBody({ load, ...form }: DialogBodyProps) {
  if (load.phase === 'loading') return <p role="status">Loading the changes…</p>;
  if (load.phase === 'ready') return <ChangeForm {...form} data={load.data} />;
  return (
    <p role="alert" className="field-error">
      {LOAD_FAILED}
    </p>
  );
}

/**
 * Modal that shows what changed on a connection's custom server (old and new text of each tool)
 * and approves it with a risk class per tool, each starting on the strictest.
 * @param props - the connection, the client and the close, approved and expiry callbacks.
 * @returns the modal.
 */
export function ConnectionChangesDialog(props: ConnectionChangesProps) {
  const { load, classes, setClasses } = useChangesLoad(props);
  const approve = useApprove(props, load.phase === 'ready' ? load.data : null, classes);
  return (
    <SettingsModal
      title={`Review changes for ${props.item.name}`}
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${CANCEL_ID}`}
      onClose={props.onClose}
    >
      <DialogBody {...{ load, classes, setClasses, approve }} onClose={props.onClose} />
    </SettingsModal>
  );
}

/** Props of ResolvedReviewSlot. */
export interface ReviewSlotProps extends Pick<ConnectionChangesProps, 'api' | 'onUnauthorized'> {
  reviewing: ConnectionItem | null;
  setReviewing: (item: ConnectionItem | null) => void;
  reload: () => void;
}

/** The review dialog of the connection being reviewed; closes and reloads the list on approval. */
export function ResolvedReviewSlot({ reviewing, setReviewing, reload, ...rest }: ReviewSlotProps) {
  if (!reviewing) return null;
  const approved = (): void => {
    setReviewing(null);
    reload();
  };
  return (
    <ConnectionChangesDialog
      {...rest}
      item={reviewing}
      onClose={() => setReviewing(null)}
      onApproved={approved}
    />
  );
}
