import { useState } from 'react';
import { SecretErrorText } from '../chat/SecretRequestCard';
import { ConfirmRemove } from './ConfirmRemove';
import type { RowProps } from './SecretsSection';

/** Confirms, then runs one removal call on a row; shows the fixed error text when it fails. */
function ConfirmedCall(props: RowProps & { action: string; question: string; done: string }) {
  const { row, secrets, control, action, question, done } = props;
  const [error, setError] = useState('');
  const call = action === 'Revoke' ? secrets.revoke : secrets.deleteRecord;
  const confirm = async (): Promise<boolean> => {
    const failed = await control.run(() => call(row.id), done);
    setError(failed ?? '');
    return failed === null;
  };
  return (
    <>
      <ConfirmRemove
        action={action}
        subject={row.name}
        question={question}
        groupLabel={`Confirm ${action === 'Revoke' ? 'revoking' : 'deleting'} ${row.name}`}
        onConfirm={confirm}
      />
      <SecretErrorText id={`secret-${row.id}-error`} text={error} />
    </>
  );
}

/**
 * Revokes a secret after a confirm.
 * @param props - the row, secrets client and control.
 * @returns the button and its error text.
 */
export function RevokeButton(props: RowProps) {
  const question = `Revoke ${props.row.name}? Its name stays taken until the revoked row is deleted.`;
  return <ConfirmedCall {...props} action="Revoke" question={question} done="Secret revoked." />;
}

/**
 * Deletes the record of a revoked secret after a confirm, which frees its name.
 * @param props - the row, secrets client and control.
 * @returns the button and its error text.
 */
export function SecretDeleteButton(props: RowProps) {
  const question = 'Delete this record? Its name can be used again.';
  return <ConfirmedCall {...props} action="Delete" question={question} done="Secret deleted." />;
}
