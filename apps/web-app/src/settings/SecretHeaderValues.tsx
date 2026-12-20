import { useEffect, useState } from 'react';
import { SecretErrorText } from '../chat/SecretRequestCard';
import { isSecretAuthError, type PublicSecretValue } from '../secretsApi';
import type { RowProps } from './SecretsSection';

interface Loaded {
  values: PublicSecretValue[] | null;
  failed: boolean;
}

const NOT_LOADED: Loaded = { values: null, failed: false };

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

function publicText(name: string, set: boolean, { values, failed }: Loaded): string {
  if (!set) return 'Not set';
  if (failed) return 'Unavailable';
  if (values === null) return 'Loading…';
  return values.find((entry) => entry.name === name)?.value ?? 'Not set';
}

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
