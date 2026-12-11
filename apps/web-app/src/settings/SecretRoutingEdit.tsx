import { useEffect, useRef, useState } from 'react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import { SecretErrorText } from '../chat/SecretRequestCard';
import type { SecretWhereMap } from '../secretWhere';
import type { RowProps } from './SecretsSection';
import { savedNote } from './secretWhereCopy';
import {
  SecretRoutingFields,
  routingBody,
  routingInvalid,
  type RoutingValue,
} from './SecretRoutingFields';

/** Props of SecretRoutingEdit. */
export type SecretRoutingEditProps = Pick<RowProps, 'row' | 'secrets'> & {
  control: Pick<RowProps['control'], 'agents' | 'run'>;
};

const startOf = ({
  pathPrefixes,
  agentIds,
  unscopedDefault,
  respectExistingAuth,
}: SecretSummary) => ({
  pathPrefixes: [...pathPrefixes],
  agentIds: [...agentIds],
  unscopedDefault,
  respectExistingAuth,
});

/** The form's routing, error and save; the call runs through the section's write runner. */
function useRoutingSave({ row, secrets, control }: SecretRoutingEditProps, onClose: () => void) {
  const [value, setValue] = useState<RoutingValue>(() => startOf(row));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    const call = () => secrets.updateRouting(row.id, routingBody(value));
    const note = (where: SecretWhereMap | null) => savedNote(where?.[row.id], control.agents);
    const failed = await control.run(call, 'Routing saved.', note);
    setBusy(false);
    setError(failed ?? '');
    if (failed === null) onClose();
  };
  return { value, setValue, error, busy, submit };
}

function EditButtons(props: { name: string; blocked: boolean; onClose: () => void }) {
  return (
    <div className="settings-actions">
      <button type="submit" className="button button-primary" disabled={props.blocked}>
        Save<span className="visually-hidden"> routing for {props.name}</span>
      </button>
      <button type="button" className="button" onClick={props.onClose}>
        Cancel
      </button>
    </div>
  );
}

function EditForm(props: SecretRoutingEditProps & { onClose: () => void }) {
  const { row, control, onClose } = props;
  const form = useRoutingSave(props, onClose);
  const blocked = form.busy || routingInvalid(form.value, row.host);
  return (
    <form onSubmit={(event) => void form.submit(event)} aria-label={`Routing for ${row.name}`}>
      <SecretRoutingFields
        host={row.host}
        agents={control.agents}
        {...form}
        onChange={form.setValue}
      />
      <SecretErrorText id={`secret-${row.id}-routing-error`} text={form.error} />
      <EditButtons name={row.name} blocked={blocked} onClose={onClose} />
    </form>
  );
}

/** Open or closed; closing gives focus back to the button that opened the form. */
function useEditOpen() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  useEffect(() => {
    if (open || !restore.current) return;
    restore.current = false;
    button.current?.focus();
  }, [open]);
  const close = (): void => {
    restore.current = true;
    setOpen(false);
  };
  return { open, show: () => setOpen(true), close, button };
}

/**
 * Edits which requests a secret serves. Renders nothing for a revoked secret. Closing gives focus
 * back to the button that opened the form.
 * @param props - the row, agents, routing call and write runner.
 * @returns the button, or the form while open.
 */
export function SecretRoutingEdit(props: SecretRoutingEditProps) {
  const edit = useEditOpen();
  if (props.row.status === 'revoked') return null;
  if (edit.open) return <EditForm {...props} onClose={edit.close} />;
  return (
    <button
      ref={edit.button}
      id={`secret-${props.row.id}-edit-routing`}
      type="button"
      className="button"
      onClick={edit.show}
    >
      Edit routing<span className="visually-hidden"> {props.row.name}</span>
    </button>
  );
}
