import { useEffect, useState } from 'react';
import { SecretErrorText } from '../chat/SecretRequestCard';
import { isSecretAuthError, type PublicSecretValue } from '../secretsApi';
import type { RowProps } from './SecretsSection';

interface Loaded {
  values: PublicSecretValue[] | null;
  failed: boolean;
}

const NOT_LOADED: Loaded = { values: null, failed: false };

/**
 * The non-secret values of a set secret, read again whenever the list brings a new row, as it
 * does after a save. A late answer for an earlier row is dropped.
 */
function usePublicValues({ row, secrets, control }: RowProps): Loaded {
  const [loaded, setLoaded] = useState(NOT_LOADED);
  const wanted = row.status === 'set' && row.injections.some((entry) => !entry.secret);
  const { onUnauthorized } = control;
  useEffect(() => {
    if (!wanted) return undefined;
    let current = true;
    secrets
      .publicValues(row.id)
      .then((values) => {
        if (current) setLoaded({ values, failed: false });
      })
      .catch((error: unknown) => {
        if (!current) return;
        if (isSecretAuthError(error)) onUnauthorized();
        else setLoaded({ values: null, failed: true });
      });
    return () => {
      current = false;
    };
  }, [row, secrets, wanted, onUnauthorized]);
  return wanted ? loaded : NOT_LOADED;
}

/** What to show for a header that is not secret. */
function publicText(name: string, set: boolean, { values, failed }: Loaded): string {
  if (!set) return 'Not set';
  if (failed) return 'Unavailable';
  if (values === null) return 'Loading…';
  return values.find((entry) => entry.name === name)?.value ?? 'Not set';
}

/**
 * The headers of a `headers` secret with their non-secret values. A secret value is never shown,
 * whatever the answer holds.
 * @param props - the row, the secrets client and the section's control.
 * @returns the list, and a fixed message when the values could not be read.
 */
export function SecretHeaderValues(props: RowProps) {
  const { row } = props;
  const loaded = usePublicValues(props);
  const set = row.status === 'set';
  const hidden = set ? 'Hidden' : 'Not set';
  return (
    <>
      <ul className="settings-list settings-help" aria-label={`Headers of ${row.name}`}>
        {row.injections.map(({ name, secret }) => (
          <li key={name}>
            {name}: {secret ? hidden : publicText(name, set, loaded)}
          </li>
        ))}
      </ul>
      <SecretErrorText
        id={`secret-${row.id}-public-error`}
        text={loaded.failed ? 'Could not load the header values.' : ''}
      />
    </>
  );
}
