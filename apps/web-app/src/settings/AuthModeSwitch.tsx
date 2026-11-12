import type { ModelProviderStatus } from '../api';
import type { ModelProviders } from './useModelProviders';

const AUTH_MODE_HELP = 'Off uses your API key.';

/** Props of AuthModeSwitch. */
export interface AuthModeSwitchProps {
  row: ModelProviderStatus;
  mp: ModelProviders;
  /** Visible label of the switch, named after the provider's subscription. */
  label: string;
}

/**
 * Switch between the stored subscription and the stored API key of a provider.
 * It always shows the server's `authMode`; a failed change leaves it where it was.
 * @param props - the provider row, the providers hook and the switch label.
 * @returns the switch row, with a stable id of `<provider>-auth-mode`.
 */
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
