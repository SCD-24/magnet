import type { ModelProviderStatus } from '../api';
import type { ModelProviders } from './useModelProviders';

const AUTH_MODE_HELP = 'Off uses your API key.';

export interface AuthModeSwitchProps {
  row: ModelProviderStatus;
  mp: ModelProviders;
  label: string;
}

export function AuthModeSwitch({ row, mp, label }: AuthModeSwitchProps) {
  const id = `${row.provider}-auth-mode`;
  const onSubscription = row.authMode === 'subscription';
  const toggle = (): void =>
    void mp.setAuthMode(row.provider, onSubscription ? 'api_key' : 'subscription');
  return (
    <div id={id} className="settings-actions">
      <label htmlFor={`${id}-switch`}>
        <input
          id={`${id}-switch`}
          type="checkbox"
          role="switch"
          checked={onSubscription}
          disabled={mp.busy}
          aria-describedby={`${id}-help`}
          onChange={toggle}
        />{' '}
        {label}
      </label>
      <span id={`${id}-help`} className="settings-help">
        {AUTH_MODE_HELP}
      </span>
    </div>
  );
}
